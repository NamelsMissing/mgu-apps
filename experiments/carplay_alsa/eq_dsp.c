#include "eq_dsp.h"

#include <math.h>
#include <string.h>

#ifndef M_PI
#define M_PI 3.14159265358979323846
#endif

/* ISO 266 2/3-octave centres; together they cover 25 Hz .. 16 kHz. */
static const double initial_hz[MGU_EQ_DEFAULT_BANDS] = {
    25, 40, 63, 100, 160, 250, 400, 630, 1000, 1600, 2500, 4000, 6300, 10000, 16000};
static int finite_value(double x) { return isfinite(x); }

void mgu_eq_defaults(MguEqConfig *config) {
    if (!config) return;
    memset(config, 0, sizeof(*config));
    config->auto_headroom = 1;
    config->band_count = MGU_EQ_DEFAULT_BANDS;
    for (int i = 0; i < MGU_EQ_DEFAULT_BANDS; ++i) {
        config->bands[i].frequency_hz = initial_hz[i];
        config->bands[i].q = 1.4;
        config->bands[i].type = MGU_EQ_PEAK;
    }
}

int mgu_eq_valid(const MguEqConfig *config, unsigned sample_rate) {
    if (!config || (sample_rate != 44100 && sample_rate != 48000 &&
                    sample_rate != 88200 && sample_rate != 96000)) return 0;
    if ((config->enabled != 0 && config->enabled != 1) ||
        (config->auto_headroom != 0 && config->auto_headroom != 1) ||
        config->band_count < 1 || config->band_count > MGU_EQ_MAX_BANDS ||
        !finite_value(config->preamp_db) || config->preamp_db < -24 || config->preamp_db > 0) return 0;
    for (unsigned i = 0; i < config->band_count; ++i) {
        const MguEqBand *b = &config->bands[i];
        const double max_q = b->type == MGU_EQ_PEAK ? 10 : 2;
        if (b->type < MGU_EQ_PEAK || b->type > MGU_EQ_HIGH_SHELF ||
            !finite_value(b->frequency_hz) || b->frequency_hz < 20 ||
            b->frequency_hz > 20000 || b->frequency_hz >= sample_rate / 2.0 ||
            !finite_value(b->gain_db) || b->gain_db < -12 || b->gain_db > 12 ||
            !finite_value(b->q) || b->q < 0.3 || b->q > max_q) return 0;
    }
    return 1;
}

/* RBJ / W3C Audio EQ Cookbook: peaking, low shelf and high shelf. */
int mgu_eq_coefficients(const MguEqBand *b, unsigned sample_rate, MguEqBiquad *c) {
    if (!b || !c || !sample_rate) return -1;
    const double w = 2.0 * M_PI * b->frequency_hz / sample_rate;
    const double a = pow(10.0, b->gain_db / 40.0), cw = cos(w);
    const double alpha = sin(w) / (2.0 * b->q);
    double b0, b1, b2, a0, a1, a2;
    if (b->type == MGU_EQ_LOW_SHELF || b->type == MGU_EQ_HIGH_SHELF) {
        const double s = 2.0 * sqrt(a) * alpha, sign = b->type == MGU_EQ_LOW_SHELF ? 1.0 : -1.0;
        b0 = a * ((a + 1) - sign * (a - 1) * cw + s);
        b1 = sign * 2.0 * a * ((a - 1) - sign * (a + 1) * cw);
        b2 = a * ((a + 1) - sign * (a - 1) * cw - s);
        a0 = (a + 1) + sign * (a - 1) * cw + s;
        a1 = -sign * 2.0 * ((a - 1) + sign * (a + 1) * cw);
        a2 = (a + 1) + sign * (a - 1) * cw - s;
    } else {
        b0 = 1.0 + alpha * a; b1 = -2.0 * cw; b2 = 1.0 - alpha * a;
        a0 = 1.0 + alpha / a; a1 = -2.0 * cw; a2 = 1.0 - alpha / a;
    }
    c->b0 = b0 / a0; c->b1 = b1 / a0; c->b2 = b2 / a0; c->a1 = a1 / a0; c->a2 = a2 / a0;
    return 0;
}

typedef struct { double c1, s1, c2, s2; } Trig;
static Trig trig_at(unsigned sample_rate, double hz) {
    const double w = 2.0 * M_PI * hz / sample_rate;
    Trig t = {cos(w), sin(w), cos(2 * w), sin(2 * w)};
    return t;
}
static double biquad_db(const MguEqBiquad *c, const Trig *t) {
    const double nr = c->b0 + c->b1 * t->c1 + c->b2 * t->c2, ni = -(c->b1 * t->s1 + c->b2 * t->s2);
    const double dr = 1.0 + c->a1 * t->c1 + c->a2 * t->c2, di = -(c->a1 * t->s1 + c->a2 * t->s2);
    return 10.0 * log10((nr * nr + ni * ni) / (dr * dr + di * di));
}
/* Sum of the band responses in band order, like core.js response(). */
static double curve_db(const MguEqConfig *config, const MguEqBiquad *coef, const Trig *t) {
    double db = 0;
    for (unsigned i = 0; i < config->band_count; ++i)
        if (config->bands[i].gain_db != 0) db += biquad_db(&coef[i], t);
    return db;
}

double mgu_eq_response_db(const MguEqConfig *config, unsigned sample_rate, double hz) {
    MguEqBiquad coef[MGU_EQ_MAX_BANDS];
    for (unsigned i = 0; i < config->band_count; ++i) mgu_eq_coefficients(&config->bands[i], sample_rate, &coef[i]);
    const Trig t = trig_at(sample_rate, hz);
    return curve_db(config, coef, &t);
}

/* Must match core.js headroom(): 121 log points 20 Hz .. 20 kHz plus each band
 * centre, evaluated at 48 kHz, rounded to 0.01 dB. Coefficients and trig values
 * are computed once: this runs on every reconfiguration in the audio thread. */
double mgu_eq_headroom_db(const MguEqConfig *config) {
    if (!config->auto_headroom) return config->preamp_db;
    MguEqBiquad coef[MGU_EQ_MAX_BANDS];
    int boosted = 0;
    for (unsigned i = 0; i < config->band_count; ++i) {
        mgu_eq_coefficients(&config->bands[i], 48000, &coef[i]);
        if (config->bands[i].gain_db > 0) boosted = 1;
    }
    if (!boosted) return config->preamp_db;   /* cuts only: the curve never exceeds 0 dB */
    double peak = 0;
    for (int i = 0; i <= 120; ++i) {
        const Trig t = trig_at(48000, 20.0 * pow(1000.0, i / 120.0));
        const double db = curve_db(config, coef, &t);
        if (db > peak) peak = db;
    }
    for (unsigned i = 0; i < config->band_count; ++i) {
        const Trig t = trig_at(48000, config->bands[i].frequency_hz);
        const double db = curve_db(config, coef, &t);
        if (db > peak) peak = db;
    }
    return config->preamp_db - round(peak * 100.0) / 100.0;
}

static void make_bank(MguEqBank *bank, unsigned sample_rate, const MguEqConfig *config) {
    memset(bank, 0, sizeof(*bank));
    bank->enabled = config->enabled;
    bank->band_count = config->band_count;
    bank->linear_gain = pow(10.0, mgu_eq_headroom_db(config) / 20.0);
    for (unsigned i = 0; i < config->band_count; ++i)
        mgu_eq_coefficients(&config->bands[i], sample_rate, &bank->biquads[i]);
}

static double filter_sample(MguEqBank *bank, double input, unsigned channel) {
    if (!bank->enabled) return input;
    double x = input * bank->linear_gain;
    for (unsigned i = 0; i < bank->band_count; ++i) {
        const MguEqBiquad *c = &bank->biquads[i];
        const double y = c->b0 * x + bank->z1[channel][i];
        bank->z1[channel][i] = c->b1 * x - c->a1 * y + bank->z2[channel][i];
        bank->z2[channel][i] = c->b2 * x - c->a2 * y;
        if (fabs(bank->z1[channel][i]) < 1e-30) bank->z1[channel][i] = 0;
        if (fabs(bank->z2[channel][i]) < 1e-30) bank->z2[channel][i] = 0;
        x = y;
    }
    return x;
}

int mgu_eq_init(MguEqDsp *dsp, unsigned sample_rate, unsigned channels, const MguEqConfig *config) {
    if (!dsp || (channels != 1 && channels != 2) || !mgu_eq_valid(config, sample_rate)) return -1;
    memset(dsp, 0, sizeof(*dsp));
    dsp->sample_rate = sample_rate;
    dsp->channels = channels;
    dsp->fade_frames = (unsigned)lround(sample_rate * 0.025);
    make_bank(&dsp->current, sample_rate, config);
    return 0;
}

static void begin_transition(MguEqDsp *dsp, const MguEqConfig *config) {
    MguEqBank next;
    make_bank(&next, dsp->sample_rate, config);
    const unsigned used = dsp->history_count < MGU_EQ_HISTORY_FRAMES ? dsp->history_count : MGU_EQ_HISTORY_FRAMES;
    const unsigned start = (dsp->history_pos + MGU_EQ_HISTORY_FRAMES - used) % MGU_EQ_HISTORY_FRAMES;
    for (unsigned frame = 0; frame < used; ++frame) {
        const unsigned pos = (start + frame) % MGU_EQ_HISTORY_FRAMES;
        for (unsigned ch = 0; ch < dsp->channels; ++ch)
            filter_sample(&next, dsp->history[pos][ch], ch);
    }
    dsp->previous = dsp->current;
    dsp->current = next;
    dsp->fading = 1;
    dsp->fade_remaining = dsp->fade_frames;
}

int mgu_eq_configure(MguEqDsp *dsp, const MguEqConfig *config) {
    if (!dsp || !mgu_eq_valid(config, dsp->sample_rate)) return -1;
    if (dsp->fading) {
        dsp->queued = *config;
        dsp->has_queued = 1;
    } else begin_transition(dsp, config);
    return 0;
}

unsigned mgu_eq_sample_bytes(int format) {
    switch (format) {
    case MGU_EQ_S16_LE: return 2;
    case MGU_EQ_S24_LE: return 4;
    case MGU_EQ_S24_3LE: return 3;
    default: return 0;
    }
}

int mgu_eq_process(MguEqDsp *dsp, int format, const void *in, void *out, size_t frames) {
    const unsigned bytes = mgu_eq_sample_bytes(format);
    if (!dsp || !in || !out || !bytes || frames > 4096 ||
        (dsp->channels != 1 && dsp->channels != 2)) return -1;
    const unsigned significant = format == MGU_EQ_S16_LE ? 2 : 3;
    const int32_t scale = (int32_t)1 << (significant * 8 - 1);
    const uint8_t *source = in;
    uint8_t *dest = out;
    for (size_t frame = 0; frame < frames; ++frame) {
        const double mix = dsp->fading ? 1.0 - (double)dsp->fade_remaining / dsp->fade_frames : 1.0;
        for (unsigned ch = 0; ch < dsp->channels; ++ch, source += bytes, dest += bytes) {
            int32_t pcm = (int32_t)source[0] | ((int32_t)source[1] << 8);
            if (significant == 3) pcm |= (int32_t)source[2] << 16;
            if (pcm >= scale) pcm -= 2 * scale;
            const double input = (double)pcm / scale;
            dsp->history[dsp->history_pos][ch] = (float)input;
            double output = filter_sample(&dsp->current, input, ch);
            if (dsp->fading)
                output = (1.0 - mix) * filter_sample(&dsp->previous, input, ch) + mix * output;
            if (!finite_value(output)) return -1;
            long raw = lround(output * scale);
            if (raw >= scale) { raw = scale - 1; ++dsp->clipped_samples; }
            if (raw < -scale) { raw = -scale; ++dsp->clipped_samples; }
            if (!dsp->fading && !dsp->current.enabled) {
                if (dest != source) memcpy(dest, source, bytes);
            } else {
                const uint32_t encoded = (uint32_t)raw;
                for (unsigned byte = 0; byte < bytes; ++byte)
                    dest[byte] = (uint8_t)(encoded >> (8 * byte));
            }
            if (fabs(input) > dsp->peak_in) dsp->peak_in = fabs(input);
            if (fabs((double)raw / scale) > dsp->peak_out) dsp->peak_out = fabs((double)raw / scale);
        }
        dsp->history_pos = (dsp->history_pos + 1) % MGU_EQ_HISTORY_FRAMES;
        if (dsp->history_count < MGU_EQ_HISTORY_FRAMES) ++dsp->history_count;
        if (dsp->fading && --dsp->fade_remaining == 0) {
            dsp->fading = 0;
            if (dsp->has_queued) {
                dsp->has_queued = 0;
                begin_transition(dsp, &dsp->queued);
            }
        }
    }
    dsp->frames_processed += frames;
    return 0;
}

int mgu_eq_process_s16le(MguEqDsp *dsp, const int16_t *in, int16_t *out, size_t frames) {
    return mgu_eq_process(dsp, MGU_EQ_S16_LE, in, out, frames);
}
