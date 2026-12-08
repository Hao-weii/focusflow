const express = require('express');
const { authenticate } = require('../middleware/auth.middleware');
const controller = require('../controllers/learningInsights.controller');

const router = express.Router();

router.get('/courses/:courseId/videos/:videoId/quiz', authenticate, controller.getVideoQuiz);
router.post('/courses/:courseId/videos/:videoId/quiz', authenticate, controller.generateVideoQuiz);
router.post('/courses/:courseId/videos/:videoId/quiz/publish', authenticate, controller.publishVideoQuiz);
router.patch('/courses/:courseId/videos/:videoId/quiz/items/:itemId', authenticate, controller.updateQuizItem);
router.delete('/courses/:courseId/videos/:videoId/quiz/items/:itemId', authenticate, controller.deleteQuizItem);
router.post('/courses/:courseId/videos/:videoId/quiz/items/:itemId/attempts', authenticate, controller.submitQuizAttempt);
router.get('/courses/:courseId/videos/:videoId/summary', authenticate, controller.getVideoSummary);
router.post('/courses/:courseId/videos/:videoId/summary', authenticate, controller.generateVideoSummary);
router.patch('/courses/:courseId/videos/:videoId/summary', authenticate, controller.updateVideoSummary);
router.get('/courses/:courseId/question-dashboard/students', authenticate, controller.listQuestionStudents);
router.get('/courses/:courseId/question-dashboard/students/:studentId/questions', authenticate, controller.listStudentQuestions);
router.get('/courses/:courseId/videos/:videoId/question-heatmap', authenticate, controller.getQuestionHeatmap);
router.get('/courses/:courseId/answer-ratings', authenticate, controller.listUnhelpfulAnswers);
router.post('/questions/:questionId/rating', authenticate, controller.rateAnswer);

module.exports = router;
