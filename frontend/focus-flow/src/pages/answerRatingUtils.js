export const ANSWER_RATINGS = {
  helpful: 'helpful',
  notHelpful: 'not_helpful',
};

export function ratingLabel(rating) {
  if (rating === ANSWER_RATINGS.helpful) return '有幫助';
  if (rating === ANSWER_RATINGS.notHelpful) return '沒幫助';
  return '';
}

export function isAnswerRating(rating) {
  return rating === ANSWER_RATINGS.helpful || rating === ANSWER_RATINGS.notHelpful;
}
