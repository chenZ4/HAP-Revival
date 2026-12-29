// Single-track process. Feed each decoded sample exactly once, before FFT overlap.
#include "analysis.h"
#include <ebur128.h>

typedef struct {
    float min, max;
    double energy;
    int64_t count;
} Bucket;

typedef struct {
    int run, sign;
    float last[4];
} Channel;

static Bucket wave[PLOT_WIDTH];
static Channel state[2];
static ebur128_state *meter;
static int rate, channels, bits, width, block_size, in_block;
static int64_t length, pos, clips, spikes, saturated, nonzero;
static int active_blocks, dense_blocks, peak_blocks, marker_run, dop;
static int64_t first_clip = -1, first_spike = -1;
static uint32_t used;
static double energy, block_energy, peak, block_peak;

int levels_init(int hz, int nch, int depth, int64_t n, int columns) {
    rate = hz;
    channels = nch;
    bits = depth;
    width = columns;
    length = n;
    block_size = (int)round(rate * 0.4);
    meter = ebur128_init(nch, hz, EBUR128_MODE_I | EBUR128_MODE_LRA |
                         EBUR128_MODE_TRUE_PEAK | EBUR128_MODE_HISTOGRAM);
    return meter != NULL;
}

static void measure_sample(float x, int ch) {
    Channel *s = &state[ch];
    double a = fabs(x);
    peak = fmax(peak, a);
    block_peak = fmax(block_peak, a);
    block_energy += (double)x*x;

    // A single full-scale peak does not imply clipping. Count contiguous runs
    // on each channel separately and retain the earliest location.
    int sign = x < 0 ? -1 : 1;
    double rail = bits > 0 && sign > 0 ? 1.0-ldexp(1.0, 1-bits) : 1.0;
    if (a >= rail) {
        saturated++;
        s->run = sign == s->sign ? s->run+1 : 1;
        s->sign = sign;
        if (s->run == 3) {
            clips++;
            if (first_clip < 0) first_clip = pos-2;
        }
    } else s->run = 0;

    // An isolated single-sample jump surrounded by four quiet neighbours.
    float *p = s->last;
    if (pos >= 4 && fabsf(p[2]) > 0.72f && a < 0.09 &&
        fabsf(p[0]) < 0.09f && fabsf(p[1]) < 0.09f && fabsf(p[3]) < 0.09f) {
        spikes++;
        if (first_spike < 0) first_spike = pos-2;
    }
    p[0]=p[1]; p[1]=p[2]; p[2]=p[3]; p[3]=x;
}

int levels_add(const float *pcm, const int32_t *integers, int count) {
    if (ebur128_add_frames_float(meter, pcm, count)) return 0;
    for (int i=0; i<count; i++,pos++) {
        int column = (int)((double)pos*width/length);
        Bucket *b = &wave[column < width ? column : width-1];
        int marker = -1;
        for (int ch=0; ch<channels; ch++) {
            int idx = i*channels+ch;
            float x = pcm[idx];
            b->min = b->count ? fminf(b->min,x) : x;
            b->max = b->count ? fmaxf(b->max,x) : x;
            b->energy += (double)x*x;
            b->count++;
            measure_sample(x,ch);
            if (bits && integers) {
                uint32_t sample = (uint32_t)integers[idx];
                used |= sample;
                nonzero += sample != 0;
                int byte = sample >> 24;
                marker = ch == 0 || marker == byte ? byte : -1;
            }
        }
        if (bits == 24 && rate >= 176400) {
            static int previous;
            if ((marker==5 || marker==250) && previous+marker==255) {
                if (++marker_run >= 32) dop = 1;
            } else marker_run = 0;
            previous = marker;
        }
        if (++in_block == block_size) {
            double mean = block_energy / (in_block*channels);
            if (mean > 1e-6) {
                active_blocks++;
                if (block_peak*block_peak < mean * pow(10,0.8)) dense_blocks++;
                if (block_peak >= 0.98855) peak_blocks++;
            }
            energy += block_energy;
            block_energy = block_peak = 0;
            in_block = 0;
        }
    }
    return dop ? -1 : 1;
}

int levels_print(void) {
    double loudness = NAN, range = NAN, tp = 0;
    if (pos >= block_size && ebur128_loudness_global(meter,&loudness)) return 0;
    // A very short excerpt has too few 3 s windows for a useful range.
    if (pos >= 10LL*rate && isfinite(loudness) && ebur128_loudness_range(meter,&range)) return 0;
    for (int ch=0; ch<channels; ch++) {
        double value;
        if (ebur128_true_peak(meter,ch,&value)) return 0;
        tp = fmax(tp,value);
    }
    ebur128_destroy(&meter);
    double rms = 10*log10((energy+block_energy)/(pos*channels));
    double peak_db = 20*log10(peak), true_db = 20*log10(tp);
    printf(",\"lufs\":"); number(loudness);
    printf(",\"truePeak\":"); number(true_db);
    printf(",\"samplePeak\":"); number(peak_db);
    printf(",\"plr\":"); number(true_db-loudness);
    printf(",\"lra\":"); number(range);
    printf(",\"rms\":"); number(rms);
    printf(",\"crest\":"); number(peak_db-rms);
    printf(",\"clips\":%lld,\"railSamples\":%lld,\"spikes\":%lld",
           (long long)clips,(long long)saturated,(long long)spikes);
    printf(",\"firstClip\":"); number(first_clip < 0 ? NAN : (double)first_clip/rate);
    printf(",\"firstSpike\":"); number(first_spike < 0 ? NAN : (double)first_spike/rate);
    printf(",\"blocks\":%d,\"denseBlocks\":%d,\"peakBlocks\":%d",
           active_blocks,dense_blocks,peak_blocks);
    printf(",\"occupiedBits\":");
    if (bits && used && nonzero >= 4096) printf("%d",32-__builtin_ctz(used));
    else printf("null");
    printf(",\"wave\":[");
    for (int i=0;i<width;i++) {
        Bucket b=wave[i];
        printf("%s[%.6g,%.6g,",i?",":"",b.min,b.max);
        number(b.count ? 10*log10(b.energy/b.count) : NAN);
        printf("]");
    }
    printf("]");
    return 1;
}
