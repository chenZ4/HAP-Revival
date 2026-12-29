// Read-only audio screening at the original sample rate. One process per track.
#include <Accelerate/Accelerate.h>
#include <AudioToolbox/AudioToolbox.h>
#include <stdlib.h>
#include <string.h>
#include "analysis.h"

#define N 4096
#define B 128
#define MAX_BANDS 512
#define FLOOR_DB -100.0f
static float samples[2][N], win[N], re[N], im[N], power[N/2], image[PLOT_WIDTH][B];
static float reference;
static int bands, low, active, frames, votes[MAX_BANDS], holes, eligible;
static double drops[MAX_BANDS], transitions[MAX_BANDS];

static void frame(FFTSetup setup, int channels, int x) {
    DSPSplitComplex z = {re, im};
    memset(power, 0, sizeof power);
    for (int ch=0; ch<channels; ch++) {
        vDSP_vmul(samples[ch],1,win,1,re,1,N);
        memset(im,0,sizeof im);
        vDSP_fft_zip(setup,&z,1,12,FFT_FORWARD);
        for (int i=1;i<N/2;i++) power[i]+=re[i]*re[i]+im[i]*im[i];
    }
    float p[MAX_BANDS]={0}, visual[B]={0}, peak=0;
    for(int i=1;i<N/2;i++) {
        visual[i*B/(N/2)]+=power[i];
        p[i*bands/(N/2)]+=power[i];
    }
    for(int i=0;i<B;i++) {
        reference=fmaxf(reference,visual[i]);
        image[x][i]=fmaxf(image[x][i],visual[i]);
    }
    for(int i=0;i<bands;i++) peak=fmaxf(peak,p[i]);
    frames++;
    if (peak<0.01f) return;
    active++;
    // Gaps surrounded by populated bands are supporting evidence only.
    int gaps=0, populated=0;
    for(int i=low;i<bands-2;i++) {
        float sides=fminf(p[i-1],p[i+1]);
        if (sides>peak*1e-5f) {
            populated++;
            if (sides>100*p[i]) gaps++;
        }
    }
    if (populated>=12) {
        eligible++;
        if (gaps>=2) holes++;
    }
    float tail=0;
    for(int i=bands-1;i>=low;i--) {
        tail=fmaxf(tail,p[i]);
        // Retain support for sparse harmonics across up to 16 FFT bins.
        float previous=p[i-2];
        for (int k=3;k<=bands/B+1 && k<=i;k++) previous=fmaxf(previous,p[i-k]);
        float base=fminf(p[i-1],previous);
        if (i<bands-2 && base>peak*1e-5f && base>1000*tail) {
            votes[i]++;
            drops[i]+=10*log10((double)base/fmaxf(tail,base*1e-12f));
            transitions[i]+=10*log10((double)p[i-1]/fmaxf(p[i],p[i-1]*1e-12f));
            break;
        }
    }
}

static void print_spectrum(int rate, int width) {
    int best=0, hits=0;
    for(int i=low;i<bands-2;i++){
        int count=votes[i-1]+votes[i]+votes[i+1];
        if(count>hits || (count==hits && votes[i]>votes[best])) {best=i;hits=count;}
    }
    double step=(double)rate/(2*bands);
    int hz=(int)round(step*best);
    const int edges[]={22050,24000,44100,48000,88200,96000};
    int source=0;
    for (size_t i=0;i<sizeof(edges)/sizeof(*edges);i++)
        if (rate>=80000 && rate>edges[i]*2 && abs(hz-edges[i])<=step*2) source=edges[i]*2;
    const char *result=active<32?"unknown":hits<active*0.6?"clear":
        source?"upsample":"limited";
    printf(",\"result\":\"%s\",\"hz\":%d,\"frames\":%d,\"hits\":%d,\"totalFrames\":%d,"
           "\"fft\":%d,\"hop\":%d,\"bands\":%d,\"minBand\":%d,\"maxBand\":%d,"
           "\"analysisBands\":%d,\"sourceRate\":%d,\"gapFrames\":%d,\"richFrames\":%d,"
           "\"dropDb\":",result,hz,active,hits,frames,N,N/2,B,low,bands-3,bands,
           !strcmp(result,"upsample") ? source : 0,holes,eligible);
    number(hits ? (drops[best-1]+drops[best]+drops[best+1])/hits : NAN);
    printf(",\"slopeDbPerKHz\":");
    number(hits ? (transitions[best-1]+transitions[best]+transitions[best+1])*1000/(hits*step) : NAN);
    printf(",\"floorDb\":%.0f,\"ceilingDb\":0,\"reference\":\"peak-band-power\",\"image\":[",FLOOR_DB);
    for(int x=0;x<width;x++) {
        printf("%s\"",x?",":"");
        for(int i=0;i<B;i++) {
            float db=reference>0 && image[x][i]>0 ?
                10*log10f(image[x][i]/reference) : FLOOR_DB;
            printf("%02x",(unsigned)roundf(255*(1-fmaxf(db,FLOOR_DB)/FLOOR_DB)));
        }
        printf("\"");
    }
    printf("]");
}

static const char *codec(AudioFormatID id) {
    switch (id) {
        case kAudioFormatLinearPCM: return "pcm";
        case kAudioFormatFLAC: return "flac";
        case kAudioFormatAppleLossless: return "alac";
        case kAudioFormatMPEGLayer3: return "mp3";
        case kAudioFormatMPEG4AAC:
        case kAudioFormatMPEG4AAC_HE:
        case kAudioFormatMPEG4AAC_HE_V2: return "aac";
        default: return "other";
    }
}

static const char *container(ExtAudioFileRef file) {
    AudioFileID id=NULL;
    UInt32 size=sizeof(id);
    AudioFileTypeID type=0;
    if (ExtAudioFileGetProperty(file,kExtAudioFileProperty_AudioFile,&size,&id)) return "";
    size=sizeof(type);
    if (AudioFileGetProperty(id,kAudioFilePropertyFileFormat,&size,&type)) return "";
    switch (type) {
        case kAudioFileWAVEType: return "wav";
        case kAudioFileAIFFType:
        case kAudioFileAIFCType: return "aiff";
        case kAudioFileFLACType: return "flac";
        case kAudioFileM4AType:
        case kAudioFileMPEG4Type: return "m4a";
        case kAudioFileMP3Type: return "mp3";
        default: return "";
    }
}

static int analyze(ExtAudioFileRef f) {
    AudioStreamBasicDescription src={0};
    UInt32 size=sizeof src;
    SInt64 length=0;
    if(ExtAudioFileGetProperty(f,kExtAudioFileProperty_FileDataFormat,&size,&src)) return 3;
    size=sizeof length;
    if(ExtAudioFileGetProperty(f,kExtAudioFileProperty_FileLengthFrames,&size,&length) ||
       length<=0 || !isfinite(src.mSampleRate) || src.mSampleRate<8000 ||
       src.mSampleRate>384000 || !src.mChannelsPerFrame) return 4;
    int channels=src.mChannelsPerFrame, rate=(int)round(src.mSampleRate);
    int bits=src.mBitsPerChannel;
    if (bits<0 || bits>64) return 4;
    if (!bits && (src.mFormatID==kAudioFormatAppleLossless || src.mFormatID==kAudioFormatFLAC)
        && src.mFormatFlags>=1 && src.mFormatFlags<=4)
        bits=(int[]){0,16,20,24,32}[src.mFormatFlags];
    int floating=src.mFormatID==kAudioFormatLinearPCM && (src.mFormatFlags&kAudioFormatFlagIsFloat);
    printf("{\"schema\":3,\"rate\":%d,\"channels\":%d,\"seconds\":%.6f,"
           "\"codec\":\"%s\",\"container\":\"%s\",\"float\":%s,\"bits\":%d",
           rate,channels,length/src.mSampleRate,codec(src.mFormatID),container(f),
           floating?"true":"false",bits);
    if (channels>2 || (src.mFormatID!=kAudioFormatLinearPCM &&
        src.mFormatID!=kAudioFormatFLAC && src.mFormatID!=kAudioFormatAppleLossless)) {
        puts(",\"result\":\"unsupported\"}");
        return 0;
    }
    // Core Audio lossless streams may require planar Float32. All samples
    // up to 24 signed bits are exact on the power-of-two PCM grid.
    int float_client=floating || src.mFormatID!=kAudioFormatLinearPCM;
    AudioFormatFlags flags=float_client
        ? kAudioFormatFlagsNativeFloatPacked | kAudioFormatFlagIsNonInterleaved
        : kAudioFormatFlagsNativeEndian | kAudioFormatFlagIsPacked | kAudioFormatFlagIsSignedInteger;
    UInt32 stride=float_client?4:4*channels;
    AudioStreamBasicDescription pcm={src.mSampleRate,kAudioFormatLinearPCM,
        flags,stride,1,stride,channels,32,0};
    if(ExtAudioFileSetProperty(f,kExtAudioFileProperty_ClientDataFormat,sizeof pcm,&pcm)) return 6;
    int exact=!floating && bits>0 && bits<=32 && (!float_client || bits<=24);
    bands=rate>96000 ? 512 : rate>48000 ? 256 : 128;
    low=(int)fmax(2,round(4000.0*2*bands/rate));
    int width=(int)fmax(1,fmin(PLOT_WIDTH,(length-N)/(N/2)+1));
    if (!levels_init(rate,channels,floating?0:bits,length,width)) return 7;
    grid_init(rate,length);
    FFTSetup setup=vDSP_create_fftsetup(12,kFFTRadix2);
    if(!setup) return 7;
    vDSP_hann_window(win,N,vDSP_HANN_DENORM);
    int keep=0, rc=0;
    int32_t raw[2*N];
    float decoded[2*N];
    for(SInt64 pos=0;pos<length;) {
        UInt32 n=(UInt32)fmin(N-keep,length-pos);
        struct { UInt32 count; AudioBuffer buffers[2]; } list={float_client?channels:1,{{0}}};
        if (float_client) {
            for (int ch=0;ch<channels;ch++)
                list.buffers[ch]=(AudioBuffer){1,n*sizeof(float),samples[ch]+keep};
        } else list.buffers[0]=(AudioBuffer){channels,n*stride,raw};
        if(ExtAudioFileRead(f,&n,(AudioBufferList*)&list) || !n) { rc=8; break; }
        for (unsigned i=0;i<n;i++) {
            for (int ch=0;ch<channels;ch++) {
                float value=float_client ? samples[ch][keep+i] : raw[i*channels+ch]*0x1p-31f;
                decoded[i*channels+ch]=value;
                if (!isfinite(value) || fabsf(value)>64) { rc=9; break; }
                if (float_client && exact) {
                    if (value < -1 || value >= 1) { rc=9; break; }
                    raw[i*channels+ch]=(int32_t)(value*0x1p31f);
                }
                samples[ch][keep+i]=value;
            }
            if (rc) break;
            // Do not cancel anti-phase stereo. Use the more energetic
            // channel of each sampled window, selected inside grids.c.
            grid_sample(pos+i,decoded[i*channels],decoded[i*channels+channels-1]);
        }
        if (rc) break;
        int ok=levels_add(decoded,exact?raw:NULL,n);
        if (ok<0) { rc=-1; puts(",\"result\":\"unsupported\",\"dop\":true}"); break; }
        if (!ok) { rc=10; break; }
        pos+=n;
        keep+=n;
        if (keep<N) continue;
        frame(setup,channels,(int)fmin(width-1,(pos-N/2)*(double)width/length));
        keep=N/2;
        for(int ch=0;ch<channels;ch++) memmove(samples[ch],samples[ch]+keep,sizeof(float)*keep);
    }
    vDSP_destroy_fftsetup(setup);
    if (rc) return rc<0 ? 0 : rc;
    if (!levels_print()) return 11;
    print_spectrum(rate,width);
    if (active>=32 && eligible>=16) grid_print();
    puts("}");
    return 0;
}

int main(int argc,char **argv) {
    if(argc!=2) return 1;
    CFURLRef url=CFURLCreateFromFileSystemRepresentation(NULL,(UInt8*)argv[1],strlen(argv[1]),false);
    if(!url) return 2;
    ExtAudioFileRef f;
    OSStatus status=ExtAudioFileOpenURL(url,&f);
    CFRelease(url);
    if(status) return 2;
    int rc=analyze(f);
    ExtAudioFileDispose(f);
    return rc;
}
