// Adapted from FLAC Detective mdct.py and mp3_grid.py.
// Copyright (c) 2024 Guillain d'Erceville. See ../vendor/flac-detective/LICENSE.
// Split the observations before searching. A peak found on one half must
// recur at the SAME alignment in the other half to count as strong evidence.
#include <Accelerate/Accelerate.h>
#include <stdlib.h>
#include <string.h>
#include "analysis.h"
#include "../vendor/flac-detective/window.h"

#define OBS 32
#define SPAN 3072
#define AAC 1024
#define MP3 576

static float excerpt[OBS][SPAN];
static int64_t starts[OBS];
static int next_excerpt, rate;

void grid_init(int hz, int64_t length) {
    if (hz < 32000 || hz > 48000 || length < 5LL*hz) return;
    rate = hz;
    for (int i=0; i<OBS; i++)
        starts[i] = (int64_t)((length-SPAN)*((i+0.5)/OBS));
}

void grid_sample(int64_t pos, float left, float right) {
    static float other[SPAN];
    static double energy_left, energy_right;
    if (!rate || next_excerpt==OBS || pos<starts[next_excerpt]) return;
    int i = (int)(pos-starts[next_excerpt]);
    excerpt[next_excerpt][i] = left;
    other[i]=right;
    energy_left+=left*left;
    energy_right+=right*right;
    if (i==SPAN-1) {
        if (energy_right>energy_left) memcpy(excerpt[next_excerpt],other,sizeof other);
        energy_left=energy_right=0;
        next_excerpt++;
    }
}

typedef struct {
    int holes[2][AAC];
    int bins[2][AAC];
} Curve;

// Count deep local minima. Testing rank against the threshold avoids sorting
// every neighbourhood. Empty/silent bands have no vote.
static void count_holes(Curve *c,int half,int offset,const float *mag,int n,float floor) {
    int count=0, bins=0;
    for (int start=0;start+24<=n;start+=24) {
        const float *m=mag+start;
        float max=0;
        for (int j=0;j<24;j++) max=fmaxf(max,m[j]);
        if (max < floor) continue;
        bins+=24;
        for (int j=0;j<24;j++) {
            float threshold=m[j]*100;
            if (threshold>=max) continue;
            int above=0;
            for (int k=0;k<24;k++) above+=m[k]>threshold;
            count+=above>12;
        }
    }
    c->holes[half][offset]+=count;
    c->bins[half][offset]+=bins;
}

static int ascending(const void *a,const void *b) {
    double x=*(const double *)a, y=*(const double *)b;
    return (x>y)-(x<y);
}

static void report(const char *key, const Curve *c, int period) {
    double scores[2][AAC], median[2], values[AAC];
    printf(",\"%s\":",key);
    for (int h=0;h<2;h++) {
        for (int i=0;i<period;i++) {
            if (c->bins[h][i]<3600) { printf("null"); return; }
            values[i]=scores[h][i]=(double)c->holes[h][i]/c->bins[h][i];
        }
        qsort(values,period,sizeof(double),ascending);
        median[h]=values[period/2];
        if (median[h]<0.001) { printf("null"); return; }
    }
    double best=0, repeat=0;
    for (int i=0;i<period;i++) {
        double a=scores[0][i]/median[0], b=scores[1][i]/median[1];
        if ((a+b)*0.5>best) {
            best=(a+b)*0.5;
            repeat=fmin(a,b);
        }
    }
    printf("{\"ratio\":%.3f,\"repeat\":%.3f}",best,repeat);
}

static double bessel0(double x) {
    double sum=1, term=1;
    for (int i=1;i<=32;i++) {
        term*=x*x/(4.0*i*i);
        sum+=term;
    }
    return sum;
}

static void long_blocks(FFTSetup setup,int kbd) {
    Curve curve={0};
    float wr[2048],wi[2048],re[2048],im[2048],a[AAC],b[AAC],mag[AAC];
    double rise[AAC], total=0;
    for (int i=0;i<AAC;i++) {
        double t=2.0*i/AAC-1;
        total+=bessel0(4*M_PI*sqrt(1-t*t));
        rise[i]=total;
        double phi=M_PI/AAC*(0.5+AAC/2)*(i+0.5);
        a[i]=cos(phi); b[i]=sin(phi);
    }
    total+=1;
    for (int i=0;i<2048;i++) {
        double w=kbd ? sqrt(rise[i<AAC?i:2047-i]/total) : sin(M_PI*(i+0.5)/2048);
        wr[i]=w*cos(M_PI*i/2048);
        wi[i]=-w*sin(M_PI*i/2048);
    }
    int lo=2000*2048/rate, hi=16000*2048/rate;
    DSPSplitComplex z={re,im};
    for (int j=0;j<OBS;j++) {
        for (int s=0;s<AAC;s++) {
            vDSP_vmul(excerpt[j]+s,1,wr,1,re,1,2048);
            vDSP_vmul(excerpt[j]+s,1,wi,1,im,1,2048);
            vDSP_fft_zip(setup,&z,1,11,FFT_FORWARD);
            for (int k=lo;k<hi;k++) mag[k-lo]=fabsf(re[k]*a[k]+im[k]*b[k]);
            count_holes(&curve,j%2,(starts[j]+s)%AAC,mag,hi-lo,1e-4f);
        }
    }
    report(kbd?"kbdGrid":"sineGrid",&curve,AAC);
}

static void hybrid_bank(void) {
    static const float ci[]={-0.6f,-0.535f,-0.33f,-0.185f,-0.095f,-0.041f,-0.0142f,-0.0037f};
    float w[512], matrix[64][32], basis[18][36], cs[8],ca[8];
    Curve curve={0};
    for (int i=0;i<512;i++) {
        int value=half_window[i<=256?i:512-i];
        w[i]=(i>256 && i%64 ? -value : value)/2097152.0f;
    }
    for (int i=0;i<64;i++) for (int k=0;k<32;k++)
        matrix[i][k]=cos((2*k+1)*(i-16)*M_PI/64);
    for (int m=0;m<18;m++) for (int n=0;n<36;n++)
        basis[m][n]=sin(M_PI/36*(n+0.5))*cos(M_PI/72*(2*n+19)*(2*m+1));
    for (int i=0;i<8;i++) {
        cs[i]=1/sqrtf(1+ci[i]*ci[i]);
        ca[i]=ci[i]*cs[i];
    }
    for (int j=0;j<OBS;j++) for (int phase=0;phase<32;phase++) {
        float folded[54][64], sub[54][32];
        for (int t=0;t<54;t++) {
            const float *end=excerpt[j]+511+phase+t*32;
            for (int i=0;i<64;i++) {
                float sum=0;
                for (int k=i;k<512;k+=64) sum+=end[-k]*w[k];
                folded[t][i]=sum;
            }
        }
        vDSP_mmul(&folded[0][0],1,&matrix[0][0],1,&sub[0][0],1,54,32,64);
        for (int t=1;t<54;t+=2) for (int k=1;k<32;k+=2) sub[t][k]*=-1;
        for (int q=0;q<18;q++) {
            float spec[18][32], lines[MP3];
            vDSP_mmul(&basis[0][0],1,&sub[q][0],1,&spec[0][0],1,18,32,36);
            for (int k=0;k<32;k++) for (int m=0;m<18;m++)
                lines[18*k+m]=(k%2 && q%2) ? -spec[m][k] : spec[m][k];
            for (int k=18;k<MP3;k+=18) for (int i=0;i<8;i++) {
                float up=lines[k-1-i],down=lines[k+i];
                lines[k-1-i]=up*cs[i]-down*ca[i];
                lines[k+i]=down*cs[i]+up*ca[i];
            }
            for (int k=0;k<MP3;k++) lines[k]=fabsf(lines[k]);
            count_holes(&curve,j%2,(starts[j]+phase+32*q)%MP3,lines,MP3,1e-6f);
        }
    }
    report("mp3Grid",&curve,MP3);
}

void grid_print(void) {
    if (!rate || next_excerpt!=OBS) return;
    FFTSetup setup=vDSP_create_fftsetup(11,kFFTRadix2);
    if (!setup) return;
    long_blocks(setup,0);
    long_blocks(setup,1);
    vDSP_destroy_fftsetup(setup);
    hybrid_bank();
}
