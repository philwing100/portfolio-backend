// T-009: Google -> app sync (read Google events into a backend cache and serve them).
// Mounted at /api/google-calendar/import (JWT-protected) by routes/googleCalendar.js.
// Owned by T-009; see D:\Dev\portfolio-tasks\tasks\...\T-009-google-calendar-import.md
const express = require('express');

const router = express.Router();

module.exports = router;
