/// Host-side driver for `flutter drive`, used to run the S4 integration test
/// in profile mode (where frame timings reflect the shipping AOT build).
library;

import 'package:integration_test/integration_test_driver.dart';

Future<void> main() => integrationDriver();
