import { ratingLabel, ANSWER_RATINGS } from '../pages/answerRatingUtils';

export default function AnswerRatingButtons({ value, disabled = false, onRate }) {
  return (
    <div className="answer-rating" role="group" aria-label="這則回答有沒有幫助">
      {[ANSWER_RATINGS.helpful, ANSWER_RATINGS.notHelpful].map((rating) => (
        <button
          key={rating}
          type="button"
          className={value === rating ? 'is-selected' : ''}
          aria-pressed={value === rating}
          disabled={disabled}
          onClick={() => onRate(rating)}
        >
          {ratingLabel(rating)}
        </button>
      ))}
    </div>
  );
}
