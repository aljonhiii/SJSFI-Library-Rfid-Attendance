const Database = require('better-sqlite3');
const fs = require('fs');
const path = require('path');

// Assuming your database.js is inside a folder, this points to the main project root
const baseDir = path.join(__dirname, '..'); 
const dataDir = path.join(baseDir, 'data');
const archiveDir = path.join(baseDir, 'archive');
const liveDbPath = path.join(dataDir, 'attendance.db');

// Ensure our data folders exist
if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
if (!fs.existsSync(archiveDir)) fs.mkdirSync(archiveDir, { recursive: true });

let liveDb;
let reportDb;
let isArchiving = false;

// --- 1. INITIALIZE LIVE DB (SCANNER) ---
function initLiveDb() {
    if (liveDb) liveDb.close();
    
    liveDb = new Database(liveDbPath);
    console.log('🟢 Live DB Connected at:', liveDbPath);
    
    liveDb.pragma('journal_mode = WAL'); // Speeds up the scanner significantly

    // Build Tables instantly (Synchronous!)
    liveDb.exec(`
        CREATE TABLE IF NOT EXISTS students (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            student_code TEXT UNIQUE,
            full_name TEXT,
            sex TEXT, 
            grade_level TEXT,
            profile_pic TEXT, 
            status INTEGER DEFAULT 1, 
            addedAt TEXT,
            deletedAt TEXT
        );
        CREATE TABLE IF NOT EXISTS attendance_logs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            student_id INTEGER,
            log_type TEXT,
            timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY(student_id) REFERENCES students(id)
        );
    `);
}

// --- 2. INITIALIZE REPORT DB (VIEWER) ---
function initReportDb(targetPath) {
    if (reportDb) reportDb.close();
    
    const isArchive = targetPath !== liveDbPath;
    reportDb = new Database(targetPath, { readonly: isArchive });
    console.log(`🔵 Report DB Connected at: ${targetPath} (Read-Only: ${isArchive})`);
}

// Start Connections
initLiveDb();
initReportDb(liveDbPath);

// --- 3. ARCHIVE LOGIC ---
function archiveCurrentYear(schoolYearStr) {
    if (isArchiving) throw new Error('Archiving in progress.');
    isArchiving = true;

    try {
        const targetFilename = `attendance_${schoolYearStr}.db`;
        const targetPath = path.join(archiveDir, targetFilename);

        if (fs.existsSync(targetPath)) throw new Error(`Archive for ${schoolYearStr} already exists!`);

        console.log("Safely closing databases for archiving...");
        liveDb.pragma('wal_checkpoint(TRUNCATE)');
        liveDb.close();
        reportDb.close();

        console.log("Moving file to archive folder...");
        fs.renameSync(liveDbPath, targetPath);

        // Clean up hidden SQLite files if they got left behind
        if (fs.existsSync(liveDbPath + '-wal')) fs.unlinkSync(liveDbPath + '-wal');
        if (fs.existsSync(liveDbPath + '-shm')) fs.unlinkSync(liveDbPath + '-shm');

        console.log("Rebuilding new empty database...");
        initLiveDb();
        initReportDb(liveDbPath);

        return { success: true };
    } catch (error) {
        console.error("Archive Error:", error);
        initLiveDb();
        initReportDb(liveDbPath);
        return { success: false, error: error.message };
    } finally {
        isArchiving = false;
    }
}

function switchReportDb(targetPath) {
    initReportDb(targetPath);
}

// Export everything for main.js to use
module.exports = {
    getLiveDb: () => liveDb,
    getReportDb: () => reportDb,
    getIsArchiving: () => isArchiving,
    archiveCurrentYear,
    switchReportDb,
    archiveDir,
    liveDbPath
};