require('dotenv').config();
const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = process.env.PORT || 3000;

// Middleware
app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

// Disable aggressive caching for HTML, JS and JSON so mobile browsers always get latest updates
app.use((req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.setHeader('Surrogate-Control', 'no-store');
    next();
});

// Serve static files
app.use(express.static(__dirname, {
    etag: false,
    maxAge: 0
}));

// Explicitly serve index.html for the root route to fix "Not Found" on some cloud environments
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
});

// MongoDB Connection
const MONGODB_URI = process.env.MONGODB_URI || 'mongodb://localhost:27017/mufc_academy';

mongoose.connect(MONGODB_URI)
  .then(() => console.log('Connected to MongoDB'))
  .catch(err => console.error('Failed to connect to MongoDB', err));

// Mongoose Schema & Model for global app state
const AppDataSchema = new mongoose.Schema({
    players: { type: Array, default: [] },
    pendingUsers: { type: Array, default: [] },
    messages: { type: Array, default: [] },
    matches: { type: Array, default: [] },
    practiceSession: { type: Object, default: {} },
    attendance: { type: Array, default: [] },
    academyStudents: { type: Array, default: [] },
    academyAttendance: { type: Array, default: [] },
    academyPayments: { type: Array, default: [] },
    coaches: { type: Array, default: [] },
    academyAccounts: { type: Array, default: [] },
    academyAdmins: { type: Array, default: [] },
    coachSalaries: { type: Array, default: [] },
    closedAccountMonths: { type: Array, default: [] }
}, { minimize: false, strict: false });

const AppData = mongoose.model('AppData', AppDataSchema);

// Helper to get or create the single data document
async function getAppData() {
    let data = await AppData.findOne();
    if (!data) {
        data = await AppData.create({
            players: [],
            pendingUsers: [],
            messages: [],
            matches: [],
            practiceSession: {},
            attendance: [],
            academyStudents: [],
            academyAttendance: [],
            academyPayments: [],
            coaches: [],
            academyAccounts: [],
            coachSalaries: [],
            closedAccountMonths: [],
            academyAdmins: [
                { username: 'pmnoushu010', password: 'Aamir@12345$', type: 'super' },
                { username: 'mufcacademy', password: 'admin@12345', type: 'main' },
                { username: 'academyadmin', password: 'admin', type: 'normal' },
                { username: 'shanu410', password: 'MUFC@difa03', type: 'super' }
            ]
        });
    }
    return data;
}

// REST APIs

// 1. Get entire state (used for initial load)
app.get('/api/data', async (req, res) => {
    try {
        const data = await getAppData();
        // Server-side safety cleanup: if students were deleted, remove any orphaned attendance or payment records
        if (data.academyStudents && Array.isArray(data.academyStudents) && data.academyStudents.length > 0) {
            const validIds = new Set([
                ...data.academyStudents.map(s => String(s.id)),
                ...(data.coaches || []).map(c => String(c.id || c.mobile))
            ]);
            let modified = false;
            if (data.academyAttendance && Array.isArray(data.academyAttendance)) {
                const cleanAtt = data.academyAttendance.filter(a => a && a.studentId && validIds.has(String(a.studentId)));
                if (cleanAtt.length !== data.academyAttendance.length) {
                    data.academyAttendance = cleanAtt;
                    data.markModified('academyAttendance');
                    modified = true;
                }
            }
            if (data.academyPayments && Array.isArray(data.academyPayments)) {
                const cleanPay = data.academyPayments.filter(p => p && p.studentId && validIds.has(String(p.studentId)));
                if (cleanPay.length !== data.academyPayments.length) {
                    data.academyPayments = cleanPay;
                    data.markModified('academyPayments');
                    modified = true;
                }
            }
            if (modified) {
                await data.save();
            }
        }
        res.json(data);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to fetch data' });
    }
});

// Serialize write operations to avoid read-modify-write races across concurrent users/requests
let dbWriteQueue = Promise.resolve();
function enqueueDbWrite(fn) {
    const run = dbWriteQueue.then(fn, fn);
    dbWriteQueue = run.catch(() => {});
    return run;
}

const recentSyncOpIds = new Set();
const recentSyncOpOrder = [];
function trackSyncOpId(opId) {
    if (!opId) return false;
    if (recentSyncOpIds.has(opId)) return true;
    recentSyncOpIds.add(opId);
    recentSyncOpOrder.push(opId);
    if (recentSyncOpOrder.length > 500) {
        const oldest = recentSyncOpOrder.shift();
        recentSyncOpIds.delete(oldest);
    }
    return false;
}

function isIncomingTimestampOlder(incomingTs, existingTs) {
    if (!incomingTs || !existingTs) return false;
    const incMs = Date.parse(incomingTs);
    const extMs = Date.parse(existingTs);
    if (Number.isNaN(incMs) || Number.isNaN(extMs)) return false;
    return incMs < extMs;
}

// 2. Fallback Save entire state (legacy support for app.js while refactoring)
app.post('/api/data', async (req, res) => {
    try {
        await enqueueDbWrite(async () => {
            await AppData.updateOne({}, { $set: req.body });
        });
        res.json({ success: true });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to save data' });
    }
});

// Granular Sync Endpoint to prevent race conditions
app.post('/api/sync', async (req, res) => {
    try {
        const result = await enqueueDbWrite(async () => {
            const { action, payload, lightweight } = req.body;
            if (payload && payload.opId && trackSyncOpId(payload.opId)) {
                return { status: 200, body: { success: true, duplicate: true, opId: payload.opId } };
            }

            let data = await getAppData();

            switch (action) {
                case 'ADD_MESSAGE':
                    data.messages.push(payload);
                    data.markModified('messages');
                    break;
                case 'ADD_ATTENDANCE':
                    data.attendance.push(payload);
                    data.markModified('attendance');
                    break;
                case 'UPDATE_ATTENDANCE_STATUS':
                    const attIdx = data.attendance.findIndex(a => a.id === payload.id);
                    if (attIdx !== -1) {
                        data.attendance[attIdx].status = payload.status;
                        if (payload.approvedAt) data.attendance[attIdx].approvedAt = payload.approvedAt;
                        data.markModified('attendance');
                    }
                    break;
                case 'TOGGLE_ATTENDANCE':
                    let existing = data.attendance.find(a => a.matchId === payload.sessionId && (a.playerId == payload.playerId || a.playerName === payload.playerName));
                    if (!existing) {
                        data.attendance.push({
                            id: 'att_' + Date.now(),
                            matchId: payload.sessionId,
                            type: payload.sessionId === data.practiceSession.id ? 'practice' : 'match',
                            playerId: payload.playerId,
                            playerName: payload.playerName,
                            status: 'Approved',
                            requestedAt: 'Manual (Admin)',
                            approvedAt: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
                        });
                    } else {
                        existing.status = existing.status === 'Approved' ? 'Declined' : 'Approved';
                        existing.approvedAt = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
                    }
                    data.markModified('attendance');
                    break;
                case 'ADD_PENDING_USER':
                    data.pendingUsers.push(payload);
                    data.markModified('pendingUsers');
                    break;
                case 'APPROVE_USER':
                    const userIdx = data.pendingUsers.findIndex(u => u.id === payload.id || u.mobile === payload.id);
                    if (userIdx !== -1) {
                        const user = data.pendingUsers[userIdx];
                        if (user.role === 'coach') {
                            data.coaches.push(user);
                            data.markModified('coaches');
                        } else {
                            data.players.push(user);
                            data.markModified('players');
                        }
                        data.pendingUsers.splice(userIdx, 1);
                        data.markModified('pendingUsers');
                    }
                    break;
                case 'DECLINE_USER':
                    const decIdx = data.pendingUsers.findIndex(u => u.id === payload.id || u.mobile === payload.id);
                    if (decIdx !== -1) {
                        data.pendingUsers.splice(decIdx, 1);
                        data.markModified('pendingUsers');
                    }
                    break;
                case 'UPDATE_PRACTICE':
                    data.practiceSession = payload;
                    data.markModified('practiceSession');
                    break;
                case 'ADD_ACADEMY_STUDENT':
                    data.academyStudents.push(payload);
                    data.markModified('academyStudents');
                    break;
                case 'DELETE_ACADEMY_STUDENT':
                    const targetStudentId = String(payload.id);
                    data.academyStudents = data.academyStudents.filter(s => String(s.id) !== targetStudentId);
                    if (data.academyAttendance) {
                        data.academyAttendance = data.academyAttendance.filter(a => String(a.studentId) !== targetStudentId);
                    }
                    if (data.academyPayments) {
                        data.academyPayments = data.academyPayments.filter(p => String(p.studentId) !== targetStudentId);
                    }
                    await AppData.updateOne({}, {
                        $set: {
                            academyStudents: data.academyStudents,
                            academyAttendance: data.academyAttendance,
                            academyPayments: data.academyPayments
                        }
                    });
                    return { status: 200, body: { success: true, state: data } };
                case 'ADD_ACADEMY_PAYMENT':
                    data.academyPayments.push(payload);
                    data.markModified('academyPayments');
                    break;
                case 'ADD_ACADEMY_ATTENDANCE':
                    data.academyAttendance.push(payload);
                    data.markModified('academyAttendance');
                    break;
                case 'UPSERT_ACADEMY_ATTENDANCE': {
                    const targetIdStr = String(payload.studentId);
                    data.academyAttendance = data.academyAttendance || [];
                    const existingRec = data.academyAttendance.find(a =>
                        a && a.date === payload.date && String(a.studentId) === targetIdStr && a.role !== 'coach'
                    );
                    if (existingRec) {
                        if (!isIncomingTimestampOlder(payload.markedAt, existingRec.markedAt)) {
                            existingRec.status = payload.status;
                            existingRec.markedBy = payload.markedBy;
                            existingRec.coachId = payload.coachId;
                            existingRec.markedAt = payload.markedAt;
                        }
                    } else {
                        data.academyAttendance.push({
                            date: payload.date,
                            studentId: payload.studentId,
                            status: payload.status,
                            markedBy: payload.markedBy,
                            coachId: payload.coachId,
                            markedAt: payload.markedAt
                        });
                    }
                    data.markModified('academyAttendance');

                    if (payload.markedBy && Array.isArray(data.academyStudents)) {
                        const studentObj = data.academyStudents.find(s => s && String(s.id) === targetIdStr);
                        if (studentObj && (!existingRec || !isIncomingTimestampOlder(payload.markedAt, existingRec.markedAt))) {
                            studentObj.assignedCoach = payload.markedBy;
                            data.markModified('academyStudents');
                        }
                    }
                    break;
                }
                case 'UPSERT_ACADEMY_COACH_ATTENDANCE': {
                    const coachIdStr = String(payload.coachId);
                    const mobileStr = payload.mobile ? String(payload.mobile) : null;
                    data.academyAttendance = data.academyAttendance || [];
                    const coachRec = data.academyAttendance.find(a =>
                        a && a.date === payload.date && (
                            String(a.studentId) === coachIdStr ||
                            String(a.coachId) === coachIdStr ||
                            (mobileStr && (String(a.studentId) === mobileStr || String(a.coachId) === mobileStr))
                        )
                    );
                    if (coachRec) {
                        if (!isIncomingTimestampOlder(payload.markedAt, coachRec.markedAt)) {
                            coachRec.status = payload.status;
                            coachRec.role = 'coach';
                            coachRec.markedAt = payload.markedAt;
                        }
                    } else {
                        data.academyAttendance.push({
                            date: payload.date,
                            studentId: coachIdStr,
                            status: payload.status,
                            role: 'coach',
                            markedAt: payload.markedAt
                        });
                    }
                    data.markModified('academyAttendance');

                    if (payload.accountUpdate && Array.isArray(data.academyAccounts)) {
                        const acc = data.academyAccounts.find(a => a && a.id === payload.accountUpdate.id);
                        if (acc) {
                            acc.amount = payload.accountUpdate.amount;
                            acc.description = payload.accountUpdate.description;
                            data.markModified('academyAccounts');
                        }
                    }
                    if (payload.salaryUpdate && Array.isArray(data.coachSalaries)) {
                        const sal = data.coachSalaries.find(cs => cs && String(cs.coachId) === coachIdStr && cs.month === payload.salaryUpdate.month);
                        if (sal) {
                            sal.leaveDays = payload.salaryUpdate.leaveDays;
                            sal.netSalary = payload.salaryUpdate.netSalary;
                            data.markModified('coachSalaries');
                        }
                    }
                    break;
                }
                case 'UPSERT_ACADEMY_PAYMENT': {
                    const targetIdStr = String(payload.studentId);
                    data.academyPayments = data.academyPayments || [];
                    const existingPay = data.academyPayments.find(p =>
                        p && p.month === payload.month && String(p.studentId) === targetIdStr
                    );
                    if (existingPay) {
                        if (!isIncomingTimestampOlder(payload.updatedAt, existingPay.updatedAt)) {
                            existingPay.amount = payload.amount;
                            existingPay.paid = payload.paid;
                            existingPay.status = payload.status;
                            existingPay.date = payload.date !== undefined ? payload.date : existingPay.date;
                            if (payload.history !== undefined) {
                                existingPay.history = payload.history;
                            }
                            if (payload.updatedAt) {
                                existingPay.updatedAt = payload.updatedAt;
                            }
                        }
                    } else {
                        data.academyPayments.push({
                            month: payload.month,
                            studentId: payload.studentId,
                            amount: payload.amount,
                            paid: payload.paid,
                            status: payload.status,
                            date: payload.date,
                            history: payload.history,
                            updatedAt: payload.updatedAt
                        });
                    }
                    data.markModified('academyPayments');
                    break;
                }
                case 'UPDATE_ACADEMY_REMARK': {
                    const targetIdStr = String(payload.studentId);
                    const studentObj = (data.academyStudents || []).find(s => s && String(s.id) === targetIdStr);
                    if (studentObj) {
                        studentObj.remarks = payload.remarks;
                        data.markModified('academyStudents');
                    }
                    break;
                }
                case 'UPDATE_COACH_REMARK': {
                    const coachIdStr = String(payload.coachId);
                    const mobileStr = payload.mobile ? String(payload.mobile) : null;
                    let modifiedStudents = false;
                    let modifiedCoaches = false;
                    (data.academyStudents || []).forEach(s => {
                        if (s && s.role === 'coach' && (String(s.id) === coachIdStr || String(s.contact) === coachIdStr || (mobileStr && String(s.contact) === mobileStr))) {
                            s.remarks = payload.remarks;
                            modifiedStudents = true;
                        }
                    });
                    (data.coaches || []).forEach(c => {
                        if (c && (String(c.id) === coachIdStr || String(c.mobile) === coachIdStr || (mobileStr && String(c.mobile) === mobileStr))) {
                            c.remarks = payload.remarks;
                            modifiedCoaches = true;
                        }
                    });
                    if (modifiedStudents) data.markModified('academyStudents');
                    if (modifiedCoaches) data.markModified('coaches');
                    break;
                }
                case 'ADD_ACADEMY_ACCOUNT':
                    data.academyAccounts.push(payload);
                    data.markModified('academyAccounts');
                    break;
                case 'DELETE_ACADEMY_ACCOUNT':
                    data.academyAccounts = data.academyAccounts.filter(a => a.id !== payload.id);
                    data.markModified('academyAccounts');
                    break;
                case 'ADD_ACADEMY_USER':
                    data.academyAdmins.push(payload);
                    data.markModified('academyAdmins');
                    break;
                case 'DELETE_ACADEMY_USER':
                    data.academyAdmins = data.academyAdmins.filter(u => u.username !== payload.username);
                    data.markModified('academyAdmins');
                    break;
                case 'UPDATE_PLAYER':
                    const pIdx = data.players.findIndex(p => p.id === payload.id);
                    if (pIdx !== -1) {
                        data.players[pIdx] = payload;
                        data.markModified('players');
                    }
                    break;
                case 'CLOSE_ACADEMY_MONTH':
                    data.closedAccountMonths = data.closedAccountMonths || [];
                    if (!data.closedAccountMonths.some(m => (typeof m === 'string' ? m === payload.month : m.month === payload.month))) {
                        data.closedAccountMonths.push(payload);
                        data.markModified('closedAccountMonths');
                    }
                    break;
                case 'REOPEN_ACADEMY_MONTH':
                    data.closedAccountMonths = data.closedAccountMonths || [];
                    data.closedAccountMonths = data.closedAccountMonths.filter(m => (typeof m === 'string' ? m !== payload.month : m.month !== payload.month));
                    data.markModified('closedAccountMonths');
                    break;
                default:
                    return { status: 400, body: { error: 'Unknown action' } };
            }

            await data.save();
            if (lightweight) {
                return { status: 200, body: { success: true, opId: payload && payload.opId ? payload.opId : null } };
            }
            return { status: 200, body: { success: true, state: data } };
        });

        res.status(result.status).json(result.body);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to sync data' });
    }
});

// Start Server
app.listen(PORT, () => {
    console.log(`MUFC Server running on http://localhost:${PORT}`);
});
