const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const sqlite = require('better-sqlite3');
const dbManager = require('./database.js'); // Dual-Connection Manager


const log = require('electron-log');





// 1. GLOBAL PATHS & STATE

let activeYearFile = 'current';

// Moving UP one folder to find the 'data' directory (Based on your working setup)
const dataDir = path.join(__dirname, '..', 'data'); 
const liveDbPath = path.join(dataDir, 'attendance.db'); 
const archiveDir = path.join(__dirname, '..', 'archive'); 


// 1. Format and Size Limits
log.transports.file.format = '[{y}-{m}-{d} {h}:{i}:{s}] [{level}] {text}';
log.transports.file.maxSize = 5 * 1024 * 1024; // Clears after 5MB


function getFriendlyError(error) {
    const errorString = String(error.message || error);
    if (errorString.includes('SQLITE_BUSY')) return "The database is busy right now. Please wait one second and scan again.";
    if (errorString.includes('no such column')) return "System update needed: The database is missing a column.";
    if (errorString.includes('EPERM')) return "Windows Security blocked the save. Please save to the Desktop.";
    if (errorString.includes('undefined') || errorString.includes('null')) return "The scanner read a barcode, but that student does not exist.";
    if (errorString.includes('ENOENT')) return "The system tried to open a file that doesn't exist.";
    return "Unknown System Error: " + errorString; 
}

// 2. Catch Silent Crashes
process.on('uncaughtException', (error) => log.error('CRITICAL CRASH:', error));
process.on('unhandledRejection', (error) => log.error('PROMISE REJECTION:', error));

// 3. Let Frontend Open the File
ipcMain.handle('open-log-file', async () => {
    try {
        await shell.openPath(log.transports.file.getFile().path);
        return { success: true };
    } catch (error) {
        log.error("Failed to open log file:", error);
        return { success: false };
    }
});



log.info("🚀 SJSFI Library System Booted Up Successfully!");

// 2. WINDOW CREATION 

function createWindow() {
    const mainWindow = new BrowserWindow({
        width: 1200, height: 800,
        
        // We start locked down because the first page is attendance.html
        kiosk: true,              
        autoHideMenuBar: true,    
        alwaysOnTop: true,        
        
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            webSecurity: false 
        }
    });

    // ==========================================
    // 🚦 THE KIOSK TOGGLE LOGIC 🚦
    // ==========================================
    // Every time the page changes, Electron checks the URL
    mainWindow.webContents.on('did-navigate', (event, url) => {
        
        if (url.includes('attendance.html')) {
            // 🔒 LOCK IT DOWN: Student Scanner
            console.log("Scanner active: Locking to Kiosk Mode");
            mainWindow.setKiosk(true);
            mainWindow.setAlwaysOnTop(true);
        } else {
            // 🔓 UNLOCK IT: Admin Dashboard (reports.html, etc.)
            console.log("Admin active: Unlocking normal window");
            mainWindow.setKiosk(false);
            mainWindow.setAlwaysOnTop(false);
            mainWindow.maximize(); // Makes it a normal, maximize window with the "X" to close!
        }
    });
    // ==========================================

    mainWindow.loadFile(path.join(__dirname, 'attendance.html'));
}

app.whenReady().then(() => {
    createWindow();

    // The emergency exit (Just in case!)
    globalShortcut.register('CommandOrControl+Shift+Q', () => {
        app.quit();
    });
});

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
});


// 3. SCANNER LOGIC (Session-Aware)

ipcMain.handle('process-attendance', async (event, code) => {
    if (dbManager.getIsArchiving()) return { success: false, error: "System is archiving. Please wait." };


    if (activeYearFile !== 'current') {
        console.log("❌ SCAN BLOCKED: System is viewing an archive.");
        return { success: false, error: "Can't scan while viewing an archived school year. Please switch back to Current Year." };
    }

    try {
        const db = dbManager.getReportDb(); 

    

        // 1. TRACKING: See exactly what the scanner sent
        console.log(`\n📡 SCAN RECEIVED: [${code}] (Length: ${code.length})`);


        // 2. Exact Match Search
        let student = db.prepare("SELECT * FROM students WHERE student_code = ?").get(code);
        
    
        // 3. SMART FALLBACK: If exact match fails, try ignoring spaces and invisible characters
        if (!student) {
            console.log("⚠️ Exact match failed. Trying Fuzzy Search...");
            // Searches the DB ignoring spaces on both sides
            student = db.prepare("SELECT * FROM students WHERE TRIM(student_code) = ?").get(code);
        }

        // 4. SECOND FALLBACK: Try a wildcard search (catches leading zero issues)
        if (!student) {
            student = db.prepare("SELECT * FROM students WHERE student_code LIKE ?").get(`%${code}%`);
            if (student) console.log("⚠️ Found using Wildcard! Your DB IDs have extra characters.");
        }

        // If STILL not found after 3 tries...
        if (!student) {
            console.log("❌ CRITICAL: Student absolutely not in this database.");
            return { success: false, error: `ID [${code}] not found in records.` };
        }

        console.log(`✅ MATCH FOUND: ${student.full_name} (DB ID: [${student.student_code}])`);

        if (student.status === 0) return { success: false, error: "Student is marked as Inactive/Dropped." };

        // Determine IN or OUT
        const today = new Date().toISOString().split('T')[0]; 
        const lastLog = db.prepare(`SELECT log_type FROM attendance_logs WHERE student_id = ? AND DATE(timestamp) = ? ORDER BY id DESC LIMIT 1`).get(student.id, today);
        const newLogType = (lastLog && lastLog.log_type === 'TIME IN') ? 'TIME OUT' : 'TIME IN';

        // Save Log
        db.prepare(`INSERT INTO attendance_logs (student_id, log_type) VALUES (?, ?)`).run(student.id, newLogType);

       return { 
            success: true, 
            logType: newLogType, 
            studentName: student.full_name, 
            grade: student.grade_level, 
            profilePic: student.profile_pic,
            studentCode: student.student_code
        };
    } catch (error) {
// 1. We finally USE the tool right here! (This makes the warning disappear)
        const friendlyMessage = getFriendlyError(error);

        // 2. We log the beautifully translated message to the text file
        log.error(`User Alert: ${friendlyMessage} | Tech Details: ${error.message}`);
        
        return { success: false, error: friendlyMessage };
    }
});


// 4. STUDENT CRUD (Add, Edit, Delete, Get)

ipcMain.handle('get-students', async () => {
    try {
        const db = dbManager.getReportDb(); // Supports Archives
        const rows = db.prepare(`SELECT * FROM students WHERE status = 1 ORDER BY id DESC`).all();
        return { success: true, data: rows };
    } catch (error)
{// 1. We finally USE the tool right here! (This makes the warning disappear)
        const friendlyMessage = getFriendlyError(error);

        // 2. We log the beautifully translated message to the text file
        log.error(`User Alert: ${friendlyMessage} | Tech Details: ${error.message}`);
        
        return { success: false, error: friendlyMessage };; 
    }
});

ipcMain.handle('add-student', async (event, studentData) => {
    if (dbManager.getIsArchiving()) return { success: false, error: "System is archiving." };
    try {
        const db = dbManager.getLiveDb(); 
        const { student_code, full_name, grade_level, status, profile_pic_data, profile_pic_ext, addedAt } = studentData;
        let savedPicPath = null;
        
        if (profile_pic_data && profile_pic_ext) {
            const imgDir = path.join(app.getPath('userData'), 'images');
            if (!fs.existsSync(imgDir)) fs.mkdirSync(imgDir, { recursive: true });
            savedPicPath = path.join(imgDir, `${student_code}.${profile_pic_ext}`);
            fs.writeFileSync(savedPicPath, profile_pic_data.split(';base64,').pop(), { encoding: 'base64' });
        }

        const stmt = db.prepare(`INSERT INTO students (student_code, full_name, grade_level, profile_pic, status, addedAt) VALUES (?, ?, ?, ?, ?, ?)`);
        const info = stmt.run(student_code, full_name, grade_level, savedPicPath, status ? 1 : 0, addedAt);
        return { success: true, id: info.lastInsertRowid };
    } catch (error) { // 1. We finally USE the tool right here! (This makes the warning disappear)
        const friendlyMessage = getFriendlyError(error);

        // 2. We log the beautifully translated message to the text file
        log.error(`User Alert: ${friendlyMessage} | Tech Details: ${error.message}`);
        
        return { success: false, error: friendlyMessage }; }
});

ipcMain.handle('edit-student', async (event, studentData) => {
    if (dbManager.getIsArchiving()) return { success: false, error: 'System is archiving.' };
    try {
        const db = dbManager.getLiveDb();
        const { id, full_name, grade_level, status, profile_pic_data, profile_pic_ext } = studentData;
        let savedPicPath = null;

        if (profile_pic_data && profile_pic_ext) {
            const student = db.prepare(`SELECT student_code FROM students WHERE id = ?`).get(id);
            if (student) {
                const imgDir = path.join(app.getPath('userData'), 'images');
                if (!fs.existsSync(imgDir)) fs.mkdirSync(imgDir, { recursive: true });
                savedPicPath = path.join(imgDir, `${student.student_code}.${profile_pic_ext}`);
                fs.writeFileSync(savedPicPath, profile_pic_data.split(';base64,').pop(), { encoding: 'base64' });
            }
        }

        if (savedPicPath) {
            db.prepare(`UPDATE students SET full_name = ?, grade_level = ?, status = ?, profile_pic = ? WHERE id = ?`)
              .run(full_name, grade_level, status ? 1 : 0, savedPicPath, id);
        } else {
            db.prepare(`UPDATE students SET full_name = ?, grade_level = ?, status = ? WHERE id = ?`)
              .run(full_name, grade_level, status ? 1 : 0, id);
        }
        return { success: true };
    } catch (error) { // 1. We finally USE the tool right here! (This makes the warning disappear)
        const friendlyMessage = getFriendlyError(error);

        // 2. We log the beautifully translated message to the text file
        log.error(`User Alert: ${friendlyMessage} | Tech Details: ${error.message}`);
        
        return { success: false, error: friendlyMessage }; }
});

ipcMain.handle('delete-student', async (event, id) => {
    try {
        const db = dbManager.getLiveDb();
        const currentTime = new Date().toLocaleString('en-US', { 
            year: 'numeric', month: 'short', day: 'numeric', 
            hour: '2-digit', minute: '2-digit' 
        });

        console.log(`Attempting to delete ID: ${id} at ${currentTime}`);

        const result = db.prepare('UPDATE students SET status = 0, deletedAt = ? WHERE id = ?').run(currentTime, id);

        if (result.changes > 0) {
            console.log("✅ Success: Student archived.");
            return { success: true };
        } else {
            console.log("⚠️ Warning: No student found with that ID.");
            return { success: false, error: "Student not found." };
        }
    } catch (error) { 
// 1. We finally USE the tool right here! (This makes the warning disappear)
        const friendlyMessage = getFriendlyError(error);

        // 2. We log the beautifully translated message to the text file
        log.error(`User Alert: ${friendlyMessage} | Tech Details: ${error.message}`);
        
        return { success: false, error: friendlyMessage };
    }
});

ipcMain.handle('restore-student', async (event, id) => {
    try {
        const db = dbManager.getLiveDb();
        
        // This looks perfect! 
        db.prepare(`UPDATE students SET status = 1, deletedAt = NULL WHERE id = ?`).run(id);
        
        return { success: true };
    } catch (error) { 
// 1. We finally USE the tool right here! (This makes the warning disappear)
        const friendlyMessage = getFriendlyError(error);

        // 2. We log the beautifully translated message to the text file
        log.error(`User Alert: ${friendlyMessage} | Tech Details: ${error.message}`);
        
        return { success: false, error: friendlyMessage }; 
    }
});




ipcMain.handle('get-deleted-students', async () => {
    try {
        const db = dbManager.getLiveDb(); 
        
        // 🌟 Double-check your table name (students) and column (status)
        const rows = db.prepare(`
            SELECT * FROM students 
            WHERE status = 0 
            ORDER BY deletedAt DESC
        `).all();
        
        return { success: true, data: rows };
    } catch (error) {
// 1. We finally USE the tool right here! (This makes the warning disappear)
        const friendlyMessage = getFriendlyError(error);

        // 2. We log the beautifully translated message to the text file
        log.error(`User Alert: ${friendlyMessage} | Tech Details: ${error.message}`);
        
        return { success: false, error: friendlyMessage };
    }
});


// 5. REPORTS & SESSION SWITCHING

ipcMain.handle('get-logs', async (event, date) => {
    try {
        const db = dbManager.getReportDb(); 
        const query = `
            SELECT students.student_code, students.full_name, students.grade_level, 
                   attendance_logs.log_type, attendance_logs.timestamp 
            FROM attendance_logs 
            JOIN students ON attendance_logs.student_id = students.id 
            WHERE DATE(attendance_logs.timestamp) = ? 
            ORDER BY attendance_logs.timestamp DESC`;
        return { success: true, data: db.prepare(query).all(date) };
    } catch (error) { // 1. We finally USE the tool right here! (This makes the warning disappear)
        const friendlyMessage = getFriendlyError(error);

        // 2. We log the beautifully translated message to the text file
        log.error(`User Alert: ${friendlyMessage} | Tech Details: ${error.message}`);
        
        return { success: false, error: friendlyMessage };}
});

ipcMain.handle('get-logs-range', async (event, start, end) => {
    try {
        const db = dbManager.getReportDb(); 
        const query = `
            SELECT students.id, students.full_name, students.grade_level, 
                   attendance_logs.log_type, attendance_logs.timestamp 
            FROM attendance_logs 
            JOIN students ON attendance_logs.student_id = students.id 
            WHERE DATE(attendance_logs.timestamp) BETWEEN ? AND ? 
            ORDER BY students.id, attendance_logs.timestamp ASC`;
        return { success: true, data: db.prepare(query).all(start, end) };
    } catch (error) { // 1. We finally USE the tool right here! (This makes the warning disappear)
        const friendlyMessage = getFriendlyError(error);

        // 2. We log the beautifully translated message to the text file
        log.error(`User Alert: ${friendlyMessage} | Tech Details: ${error.message}`);
        
        return { success: false, error: friendlyMessage };}
});

// --- THIS IS WHAT MAKES YOUR ARCHIVE DROPDOWN WORK ---
ipcMain.handle('switch-report-db', async (event, fileName) => {
    activeYearFile = fileName; 
    const targetPath = (fileName === 'current') ? liveDbPath : path.join(archiveDir, fileName);
    dbManager.switchReportDb(targetPath);
    
    BrowserWindow.getAllWindows().forEach(win => {
        win.webContents.send('database-switched', fileName);
    });
    return { success: true };
});

ipcMain.handle('get-active-session-year', () => activeYearFile);
ipcMain.handle('get-current-viewing-year', () => dbManager.currentDatabaseName || 'current');

ipcMain.handle('get-archives', () => {
    // 🚀 Uses the verified 'archiveDir' from the top of main.js
    if (!fs.existsSync(archiveDir)) return [];
    
    return fs.readdirSync(archiveDir)
        .filter(f => f.endsWith('.db'))
        .map(f => ({
            fileName: f,
            label: f.replace('attendance_', '').replace('.db', '').replace('_', '-')
        }));
});

ipcMain.handle('archive-school-year', async (event, schoolYearStr) => {
    return dbManager.archiveCurrentYear(schoolYearStr);
});


// 6. EXPORTS (PDF / CSV)

ipcMain.handle('generate-clean-pdf', async (event, fileName, htmlContent) => {
    let workerWindow = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: false } });
    await workerWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(htmlContent)}`);
    const { filePath } = await dialog.showSaveDialog({
        title: 'Save Official Report', defaultPath: fileName,
        filters: [{ name: 'PDF Files', extensions: ['pdf'] }]
    });
    if (!filePath) { workerWindow.close(); return { success: false, error: "Cancelled" }; }
    try {
        const data = await workerWindow.webContents.printToPDF({ printBackground: true, pageSize: 'A4' });
        fs.writeFileSync(filePath, data);
        workerWindow.close();
        return { success: true };
    } catch (error) { workerWindow.close(); // 1. We finally USE the tool right here! (This makes the warning disappear)
        const friendlyMessage = getFriendlyError(error);

        // 2. We log the beautifully translated message to the text file
        log.error(`User Alert: ${friendlyMessage} | Tech Details: ${error.message}`);
        
        return { success: false, error: friendlyMessage };}
});

ipcMain.handle('export-students-csv', async (event) => {
    try {
        const db = dbManager.getReportDb(); 
        const students = db.prepare(`SELECT student_code, full_name, grade_level, status FROM students`).all();
        let csvContent = "student_code,full_name,grade_level,status\n";
        students.forEach(s => csvContent += `"${s.student_code}","${s.full_name}","${s.grade_level}","${s.status}"\n`);

        const { filePath } = await dialog.showSaveDialog({
            title: 'Export Student Roster', defaultPath: 'student_roster.csv',
            filters: [{ name: 'CSV Files', extensions: ['csv'] }]
        });
        if (filePath) { fs.writeFileSync(filePath, csvContent); return { success: true }; }
        return { success: false, error: 'Cancelled' };
    } catch (error) { // 1. We finally USE the tool right here! (This makes the warning disappear)
        const friendlyMessage = getFriendlyError(error);

        // 2. We log the beautifully translated message to the text file
        log.error(`User Alert: ${friendlyMessage} | Tech Details: ${error.message}`);
        
        return { success: false, error: friendlyMessage }; }
});

ipcMain.handle('import-students-csv', async (event) => {
    if (dbManager.getIsArchiving()) return { success: false, error: "System is archiving. Please wait." };
    try {
        const { canceled, filePaths } = await dialog.showOpenDialog({
            title: 'Import Students from CSV', filters: [{ name: 'CSV Files', extensions: ['csv'] }], properties: ['openFile']
        });
        if (canceled || filePaths.length === 0) return { success: false, error: 'Cancelled' };



        const currentTime = new Date().toLocaleString('en-US', { 
            year: 'numeric', month: 'short', day: 'numeric', 
            hour: '2-digit', minute: '2-digit' 
        });

        const fileContent = fs.readFileSync(filePaths[0], 'utf-8');
        const lines = fileContent.split(/\r?\n/); 
        if (lines.length < 2) return { success: false, error: 'CSV file is empty.' };

        const headers = lines[0].split(',').map(h => h.replace(/(^"|"$)/g, '').trim().toLowerCase());
        const colMap = {
            student_code: headers.indexOf('student_code'), full_name: headers.indexOf('full_name'),
            grade_level: headers.indexOf('grade_level'), status: headers.indexOf('status')
        };
        if (colMap.student_code === -1 || colMap.full_name === -1) return { success: false, error: "Missing required columns." };

        const db = dbManager.getLiveDb();
        const insertStmt = db.prepare(`INSERT OR IGNORE INTO students (student_code, full_name, grade_level, status, addedAt) VALUES (?, ?, ?, ?, ?)`);

const massImport = db.transaction((rows) => {
            let importCount = 0;
            let skippedCount = 0;
            
            for (let i = 1; i < rows.length; i++) {
                if (!rows[i].trim()) continue; 
                
                const rowData = rows[i].split(/,(?=(?:(?:[^"]*"){2})*[^"]*$)/).map(s => s.replace(/(^"|"$)/g, '').trim());
                const s_code = rowData[colMap.student_code];
                const f_name = rowData[colMap.full_name];
                const grade = colMap.grade_level !== -1 ? rowData[colMap.grade_level] : '';
                let status = 1; 
                
                if (colMap.status !== -1 && rowData[colMap.status] !== undefined) {
                    const parsedStatus = parseInt(rowData[colMap.status]);
                    if (!isNaN(parsedStatus)) status = parsedStatus;
                }
                
                if (s_code && f_name) { 
                    // Run the insert
                    const info = insertStmt.run(s_code, f_name, grade, status, currentTime); 
                    
                    // Check if SQLite actually inserted it, or if it was a duplicate!
                    if (info.changes > 0) {
                        importCount++; 
                    } else {
                        skippedCount++;
                        console.log(`❌ SKIPPED (Duplicate ID): ${f_name} - ${s_code}`);
                    }
                } else {
                    skippedCount++;
                    console.log(`⚠️ SKIPPED (Missing Name or Code) on Row ${i + 1}`);
                }
            }
            
            console.log(`✅ IMPORT COMPLETE: ${importCount} inserted, ${skippedCount} skipped.`);
            return importCount;
        });
        return { success: true, count: massImport(lines) };
    } catch (error) { // 1. We finally USE the tool right here! (This makes the warning disappear)
        const friendlyMessage = getFriendlyError(error);

        // 2. We log the beautifully translated message to the text file
        log.error(`User Alert: ${friendlyMessage} | Tech Details: ${error.message}`);
        
        return { success: false, error: friendlyMessage }; }
});





