#ifndef HAP_ANALYSIS_H
#define HAP_ANALYSIS_H

#include <math.h>
#include <stdint.h>
#include <stdio.h>

#define PLOT_WIDTH 512

// Non-finite levels (e.g. digital silence) do not have a numerical dB value.
static inline void number(double value) {
    if (isfinite(value)) printf("%.4f", value);
    else printf("null");
}

int levels_init(int rate, int channels, int bits, int64_t length, int width);
int levels_add(const float *interleaved, const int32_t *integers, int count);
int levels_print(void);

void grid_init(int rate, int64_t length);
void grid_sample(int64_t pos, float left, float right);
void grid_print(void);

#endif
