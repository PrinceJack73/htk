/// Exponential reconnect policy: 1 s → 2 s → 4 s … capped at 30 s.
class BackoffPolicy {
  BackoffPolicy({
    this.initial = const Duration(seconds: 1),
    this.max = const Duration(seconds: 30),
    this.multiplier = 2,
  });

  final Duration initial;
  final Duration max;
  final double multiplier;

  int _attempt = 0;

  /// Number of delays handed out since the last [reset].
  int get attempt => _attempt;

  /// The next delay, advancing the attempt counter.
  Duration next() {
    final factor = _pow(multiplier, _attempt);
    final micros = (initial.inMicroseconds * factor).round();
    _attempt++;
    return Duration(
      microseconds: micros > max.inMicroseconds ? max.inMicroseconds : micros,
    );
  }

  /// The delay a given zero-based attempt would use, without advancing.
  Duration delayFor(int attempt) {
    final factor = _pow(multiplier, attempt);
    final micros = (initial.inMicroseconds * factor).round();
    return Duration(
      microseconds: micros > max.inMicroseconds ? max.inMicroseconds : micros,
    );
  }

  void reset() => _attempt = 0;

  static double _pow(double base, int exponent) {
    var result = 1.0;
    for (var i = 0; i < exponent; i++) {
      result *= base;
    }
    return result;
  }
}
