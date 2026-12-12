import 'package:flutter/services.dart';

/// Keep leading zeros, punctuation and other validation rules intact. Both
/// Arabic digit ranges occupy one UTF-16 code unit per digit, just like ASCII.
String normalizeAuthDigits(String input) =>
    input.replaceAllMapped(RegExp(r'[\u0660-\u0669\u06F0-\u06F9]'), (match) {
      final digit = match[0]!.codeUnitAt(0);
      return (digit - (digit < 0x06F0 ? 0x0660 : 0x06F0)).toString();
    });

/// Apply before Flutter's ASCII-only filter, including paste and OS autofill.
class AuthDigitFormatter extends TextInputFormatter {
  const AuthDigitFormatter();

  @override
  TextEditingValue formatEditUpdate(
    TextEditingValue oldValue,
    TextEditingValue newValue,
  ) => newValue.copyWith(text: normalizeAuthDigits(newValue.text));
}
