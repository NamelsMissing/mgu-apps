/* Link-time only. Every libm function the native CarPlay code uses must be
 * listed here: the stub carries the soname libm.so.6, so the real libm is not
 * searched for anything it lacks. */
double pow(double x, double y) { (void)x; (void)y; return 0; }
double sin(double x) { (void)x; return 0; }
double cos(double x) { (void)x; return 0; }
double tan(double x) { (void)x; return 0; }
void sincos(double x, double *s, double *c) { (void)x; *s = 0; *c = 0; }
long lround(double x) { (void)x; return 0; }
double round(double x) { (void)x; return 0; }
double sqrt(double x) { (void)x; return 0; }
double exp(double x) { (void)x; return 0; }
double log(double x) { (void)x; return 0; }
double log10(double x) { (void)x; return 0; }
