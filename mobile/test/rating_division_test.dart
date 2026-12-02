import 'package:field/src/ranking/rating_division.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  group('Field rating divisions', () {
    test('Division 5 is the entry division and Division 1 is the top', () {
      expect(divisionFromRating(700), RatingDivision.division5);
      expect(divisionFromRating(-50), RatingDivision.division5);
      expect(divisionFromRating(899), RatingDivision.division5);
      expect(divisionFromRating(900), RatingDivision.division4);
      expect(divisionFromRating(1099), RatingDivision.division4);
      expect(divisionFromRating(1100), RatingDivision.division3);
      expect(divisionFromRating(1249), RatingDivision.division3);
      expect(divisionFromRating(1250), RatingDivision.division2);
      expect(divisionFromRating(1399), RatingDivision.division2);
      expect(divisionFromRating(1400), RatingDivision.division1);
    });

    test('each division exposes the correct next promotion target', () {
      expect(RatingDivision.division5.nextDivisionRating, 900);
      expect(RatingDivision.division4.nextDivisionRating, 1100);
      expect(RatingDivision.division3.nextDivisionRating, 1250);
      expect(RatingDivision.division2.nextDivisionRating, 1400);
      expect(RatingDivision.division1.nextDivisionRating, isNull);
    });
  });
}
