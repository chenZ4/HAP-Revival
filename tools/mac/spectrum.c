// Offline bandwidth screening. Native AudioToolbox decoder, no resampling.
#include <Accelerate/Accelerate.h>
#include <AudioToolbox/AudioToolbox.h>
#include <math.h>
#include <stdio.h>
#include <string.h>
#define N 4096
#define B 128
#define W 512
#define FLOOR_DB -100.0f
#define LOW_BAND (B/5)
static float samples[2][N], win[N], re[N], im[N], power[N/2], image[W][B];
static int votes[B], active, frames;
static float reference;

static void frame(FFTSetup setup, int channels, int x) {
    DSPSplitComplex z = {re, im};
    memset(power, 0, sizeof power);
    for (int ch=0; ch<channels; ch++) {
        vDSP_vmul(samples[ch],1,win,1,re,1,N);
        memset(im,0,sizeof im);
        vDSP_fft_zip(setup,&z,1,12,FFT_FORWARD);
        for (int i=1;i<N/2;i++) power[i]+=re[i]*re[i]+im[i]*im[i];
    }
    float p[B]={0}, peak=0;
    for(int i=1;i<N/2;i++) p[i*B/(N/2)]+=power[i];
    for(int i=0;i<B;i++) {
        peak=fmaxf(peak,p[i]);
        image[x][i]=fmaxf(image[x][i],p[i]);
    }
    frames++;
    reference=fmaxf(reference,peak);
    if (peak<0.01f) return;
    active++;
    float tail=0;
    for(int i=B-1;i>=LOW_BAND;i--) {
        tail=fmaxf(tail,p[i]);
        if(i<B-2 && p[i-2]>peak*1e-5f && p[i-1]>peak*1e-5f &&
           fminf(p[i-1],p[i-2])>1000*tail) {
            votes[i]++;
            break;
        }
    }
}

int main(int argc,char **argv) {
    if(argc!=2) return 1;
    CFURLRef url=CFURLCreateFromFileSystemRepresentation(NULL,(UInt8*)argv[1],strlen(argv[1]),false);
    ExtAudioFileRef f;
    if(!url || ExtAudioFileOpenURL(url,&f)) return 2;
    CFRelease(url);
    AudioStreamBasicDescription src={0};
    UInt32 size=sizeof src;
    SInt64 length=0;
    if(ExtAudioFileGetProperty(f,kExtAudioFileProperty_FileDataFormat,&size,&src)) return 3;
    size=sizeof length;
    if(ExtAudioFileGetProperty(f,kExtAudioFileProperty_FileLengthFrames,&size,&length) ||
       length<=0 || !isfinite(src.mSampleRate) || src.mSampleRate<=0 ||
       !src.mChannelsPerFrame) return 4;
    if(src.mChannelsPerFrame>2) return 5;
    if(src.mFormatID!=kAudioFormatLinearPCM && src.mFormatID!=kAudioFormatFLAC &&
       src.mFormatID!=kAudioFormatAppleLossless) return 5;
    int channels=src.mChannelsPerFrame;
    AudioStreamBasicDescription pcm={src.mSampleRate,kAudioFormatLinearPCM,
        kAudioFormatFlagsNativeFloatPacked|kAudioFormatFlagIsNonInterleaved,4,1,4,channels,32,0};
    if(ExtAudioFileSetProperty(f,kExtAudioFileProperty_ClientDataFormat,sizeof pcm,&pcm)) return 6;
    FFTSetup setup=vDSP_create_fftsetup(12,kFFTRadix2);
    if(!setup) return 7;
    vDSP_hann_window(win,N,vDSP_HANN_DENORM);
    struct {UInt32 n; AudioBuffer buffers[2];} list={channels,{{0}}};
    // Bucket by frame centre. Avoid artificial gaps in short clips.
    int width=(int)fmax(1,fmin(W,(length-N)/(N/2)+1));
    int keep=0;
    for(SInt64 pos=0;pos<length;) {
        UInt32 n=N-keep;
        for(int ch=0;ch<channels;ch++)
            list.buffers[ch]=(AudioBuffer){1,n*sizeof(float),samples[ch]+keep};
        if(ExtAudioFileRead(f,&n,(AudioBufferList*)&list)) return 8;
        if(!n) return 9;
        pos+=n;
        if(n+keep<N) {
            keep+=n;
            continue;
        }
        frame(setup,channels,(int)fmin(width-1,(pos-N/2)*(double)width/length));
        keep=N/2;
        for(int ch=0;ch<channels;ch++) memmove(samples[ch],samples[ch]+keep,sizeof(float)*keep);
    }
    ExtAudioFileDispose(f);
    vDSP_destroy_fftsetup(setup);
    int best=0, hits=0;
    for(int i=1;i<B-1;i++){
        int count=votes[i-1]+votes[i]+votes[i+1];
        if(count>hits || (count==hits && votes[i]>votes[best])) {best=i;hits=count;}
    }
    int hz=(int)round(src.mSampleRate*best/(2*B));
    const char *result=active<32?"unknown":hits<active*0.6?"clear":
        (src.mSampleRate>=80000 && (abs(hz-22050)<900 || abs(hz-24000)<900))?"upsample":"limited";
    printf("{\"schema\":2,\"result\":\"%s\",\"rate\":%.0f,\"seconds\":%.6f,"
           "\"hz\":%d,\"frames\":%d,\"hits\":%d,\"totalFrames\":%d,\"channels\":%d,"
           "\"fft\":%d,\"hop\":%d,\"bands\":%d,\"minBand\":%d,\"maxBand\":%d,"
           "\"floorDb\":%.0f,\"ceilingDb\":0,\"reference\":\"peak-band-power\",\"image\":[",
           result,src.mSampleRate,length/src.mSampleRate,hz,active,hits,frames,
           channels,N,N/2,B,LOW_BAND,B-3,FLOOR_DB);
    for(int x=0;x<width;x++) {
        printf("%s\"",x?",":"");
        for(int i=0;i<B;i++) {
            float db=reference>0 && image[x][i]>0 ?
                10*log10f(image[x][i]/reference) : FLOOR_DB;
            printf("%02x",(unsigned)roundf(255*(1-fmaxf(db,FLOOR_DB)/FLOOR_DB)));
        }
        printf("\"");
    }
    puts("]}");
    return 0;
}
