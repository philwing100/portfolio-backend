// T-010: app -> Google sync (scheduled tasks as events in a "Portfolio tasks" calendar,
// with edits made in Google flowing back to the tasks).
// Mounted at /api/google-calendar/export (JWT-protected) by routes/googleCalendar.js.
// Owned by T-010; see D:\Dev\portfolio-tasks\tasks\...\T-010-google-calendar-export.md
const express = require('express');

const router = express.Router();

module.exports = router;
