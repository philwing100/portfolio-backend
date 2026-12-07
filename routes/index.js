//Index.js
const express = require('express');
const router = express.Router();

// Import other route modules
const listsRouter = require('./lists');
const streaksRouter = require('./streaks');
const authRouter = require('./auth');
const flashcardsRouter = require('./flashcards');
const googleCalendarRouter = require('./googleCalendar');
//console.log('loaded index.js');

// Define routes
router.use('/lists', listsRouter);
router.use('/streaks', streaksRouter);
// Public Google Calendar OAuth callback (before /auth so it isn't shadowed; /auth/* skips the JWT guard)
router.use('/auth/google-calendar', googleCalendarRouter.publicRouter);
router.use('/auth', authRouter);
router.use('/google-calendar', googleCalendarRouter);
router.use('/flashcards', flashcardsRouter);
router.use('/card-audio', require('./cardAudio')); // T-018 pre-rendered card audio

module.exports = router;
