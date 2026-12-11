/* glibc 2.17 compatibility, linked into cores built with -Ofast only. */
#define HIDDEN __attribute__((visibility("hidden")))

/* libmvec (glibc 2.22) SSE2 variants that -Ofast loops call; scalar fallbacks. */
#include <math.h>
#include <emmintrin.h>
HIDDEN __m128d _ZGVbN2v_sin(__m128d x)
{
    double v[2]; _mm_storeu_pd(v, x); return _mm_set_pd(sin(v[1]), sin(v[0]));
}
HIDDEN __m128d _ZGVbN2v_cos(__m128d x)
{
    double v[2]; _mm_storeu_pd(v, x); return _mm_set_pd(cos(v[1]), cos(v[0]));
}
