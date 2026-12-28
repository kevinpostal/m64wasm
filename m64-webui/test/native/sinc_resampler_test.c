#include <assert.h>
#include <math.h>
#include <stdlib.h>
#include <string.h>

#include <audio/audio_resampler.h>

/*
 * Allocation fault injection, following the nearest_resampler_test
 * convention: the build defines calloc=test_calloc for sinc_resampler.c
 * and malloc=test_malloc for memalign.c (see the CMake note in the
 * handoff).  The #undef keeps this file's own calls real.
 */
static int deny_calloc;
static int deny_malloc;

void *test_calloc(size_t count, size_t size)
{
    return deny_calloc ? NULL : calloc(count, size);
}

#undef malloc
void *malloc(size_t size);
void *test_malloc(size_t size)
{
    void *ptr = deny_malloc ? NULL : malloc(size);
    /* Poison with a nonzero byte pattern: a fresh-instance silence
     * check must not pass merely because malloc handed back a
     * zero-filled page.  init overwrites the phase table and (since
     * the fix) zeroes the ring buffers, so only uninitialised ring
     * storage shows through. */
    if (ptr)
        memset(ptr, 0x3f, size);
    return ptr;
}

/*
 * Standalone unit tests for the sinc resampler driver, driven directly
 * through the exported sinc_resampler vtable (not the registry) with a
 * zero SIMD mask, i.e. the portable C process path.
 *
 * init zeroes the sample ring buffers, so a fresh instance fed silence
 * yields exact silence from its very first output frames (regression
 * check below, no priming).  The value assertions additionally prime
 * with a long constant run (far more frames than the largest tap count
 * at the tested bandwidths, <= 1024) and discard it, so steady-state
 * history is fully established before measured inputs arrive.
 *
 * No expected sample is computed by reimplementing the filter.  Checks
 * are properties with independently known results:
 *   - exact output frame counts for dyadic ratios (closed forms below),
 *   - silence in -> exact silence out, per channel,
 *   - constant (DC) input -> steady output within a stated tolerance,
 *     with the right channel exactly -1/2 of the left for in = (.5,-.25),
 *   - exact linearity under scaling by 2 and negation (dyadic inputs,
 *     so every product and partial sum scales exactly),
 *   - chunked processing (including empty calls) is bit-identical to a
 *     single call, which pins the carried phase/buffer state.
 *
 * DC tolerance: 0.02 absolute on a 0.5 DC level (0.01 on -0.25).  The
 * windowed-sinc coefficient sums are not exactly 1; the worst observed
 * deviation is LOWEST at ratio 2 (about 0.0095 on 0.5, ~1.9%, between
 * alternating phases).  0.02 covers that with margin on every quality
 * and bandwidth tested without pinning coefficient values.
 */

#define DC_TOL 0.02f
#define MAX_FRAMES 8192
#define PRIME_FRAMES 1500

static float prime_buf[PRIME_FRAMES * 2];
static float prime_out[(PRIME_FRAMES + 2) * 2];
static float input_buf[MAX_FRAMES * 2];
static float output_buf[MAX_FRAMES * 2];
static float output_buf2[MAX_FRAMES * 2];

static void fill_constant(float *buf, size_t frames, float left, float right)
{
    size_t i;
    for (i = 0; i < frames; i++)
    {
        buf[2 * i]     = left;
        buf[2 * i + 1] = right;
    }
}

/* Deterministic dyadic pattern: multiples of 1/16 in [-1/2, 1/2]. */
static void fill_pattern(float *buf, size_t frames)
{
    size_t i;
    for (i = 0; i < frames; i++)
    {
        buf[2 * i]     = (float)((int)((i * 7 + 3) % 17) - 8) / 16.0f;
        buf[2 * i + 1] = (float)((int)((i * 5 + 1) % 13) - 6) / 16.0f;
    }
}

static void *open_resampler(enum resampler_quality quality, double bandwidth)
{
    void *state = sinc_resampler.init(NULL, bandwidth, quality, 0);
    assert(state);
    return state;
}

/* Run one process call; returns output_frames. */
static size_t run_call(void *state, const float *in, size_t in_frames,
                       double ratio, float *out, size_t out_capacity)
{
    struct resampler_data data;
    data.data_in      = in;
    data.data_out     = out;
    data.input_frames = in_frames;
    data.output_frames = 9999;
    data.ratio        = ratio;
    sinc_resampler.process(state, &data);
    assert(data.output_frames != 9999);
    assert(data.output_frames <= out_capacity);
    return data.output_frames;
}

static void prime(void *state, float left, float right)
{
    fill_constant(prime_buf, PRIME_FRAMES, left, right);
    run_call(state, prime_buf, PRIME_FRAMES, 1.0, prime_out, PRIME_FRAMES + 2);
}

static void check_subject_fields(void)
{
    assert(sinc_resampler.api_version == RESAMPLER_API_VERSION);
    assert(!strcmp(sinc_resampler.ident, "sinc"));
    assert(!strcmp(sinc_resampler.short_ident, "sinc"));
    assert(sinc_resampler.init && sinc_resampler.process && sinc_resampler.free);
}

/* Exact frame counts from a fresh instance.  With step = phases/ratio
 * output frames are emitted while the carried time is below `phases`,
 * and an input frame is consumed per `phases` of time.  For dyadic
 * ratios the step divides or is a multiple of `phases`, giving the
 * closed forms ratio * (n + 1) for ratio >= 1 and ceil((n + 1) * ratio)
 * for ratio < 1 (n >= 1); the table pins both branches plus n = 1. */
static void check_frame_counts_fresh(void)
{
    static const struct { double ratio; size_t n; size_t expected; } cases[] = {
        {1.0, 1, 2}, {1.0, 2, 3}, {1.0, 7, 8},
        {2.0, 1, 4}, {2.0, 3, 8}, {2.0, 10, 22},
        {4.0, 1, 8}, {4.0, 5, 24},
        {0.5, 1, 1}, {0.5, 2, 2}, {0.5, 3, 2}, {0.5, 4, 3}, {0.5, 9, 5},
        {0.25, 1, 1}, {0.25, 3, 1}, {0.25, 4, 2}, {0.25, 100, 26},
    };
    size_t c;
    for (c = 0; c < sizeof cases / sizeof cases[0]; c++)
    {
        void *state = open_resampler(RESAMPLER_QUALITY_NORMAL, 1.0);
        size_t out;
        memset(output_buf, 0, sizeof output_buf);
        for (out = 0; out < MAX_FRAMES * 2; out++)
            output_buf[out] = 777.0f;
        fill_constant(input_buf, cases[c].n, 0.25f, -0.25f);
        out = run_call(state, input_buf, cases[c].n, cases[c].ratio,
                       output_buf, MAX_FRAMES);
        assert(out == cases[c].expected);
        /* Nothing was written past the reported output frames. */
        assert(output_buf[2 * out] == 777.0f);
        sinc_resampler.free(state);
    }
}

/* Per-call counts when one instance is fed in chunks follow the same
 * cumulative closed forms; the carried time (not the call) decides. */
static void check_frame_counts_chunked(void)
{
    static const struct { double ratio; size_t chunks[6]; size_t per_call[6]; }
    sequences[] = {
        {2.0, {3, 1, 0, 2, 5, 0}, {8, 2, 0, 4, 10, 0}},
        {0.5, {1, 1, 1, 1, 0, 4}, {1, 1, 0, 1, 0, 2}},
        {1.0, {2, 0, 3, 0, 0, 0}, {3, 0, 3, 0, 0, 0}},
    };
    size_t s, k;
    for (s = 0; s < sizeof sequences / sizeof sequences[0]; s++)
    {
        void *state = open_resampler(RESAMPLER_QUALITY_NORMAL, 1.0);
        float *out_at = output_buf;
        for (k = 0; k < 6; k++)
        {
            float sentinel[2] = {777.0f, 777.0f};
            size_t got;
            if (!sequences[s].chunks[k])
            {
                struct resampler_data data;
                data.data_in       = input_buf;
                data.data_out      = sentinel;
                data.input_frames  = 0;
                data.output_frames = 9999;
                data.ratio         = sequences[s].ratio;
                sinc_resampler.process(state, &data);
                assert(data.output_frames == 0);
                assert(sentinel[0] == 777.0f && sentinel[1] == 777.0f);
                continue;
            }
            fill_constant(input_buf, sequences[s].chunks[k], 0.0f, 0.0f);
            got = run_call(state, input_buf, sequences[s].chunks[k],
                           sequences[s].ratio, out_at, MAX_FRAMES);
            assert(got == sequences[s].per_call[k]);
            out_at += 2 * got;
        }
        sinc_resampler.free(state);
    }
}

/* Regression: a fresh instance has zeroed ring buffers, so silent
 * input yields exact 0.0f from the first output frames, with no
 * priming, on every quality and at up- and downsampling ratios. */
static void check_fresh_silence(enum resampler_quality quality)
{
    static const double ratios[] = {0.5, 1.0, 2.0};
    size_t r, i;
    for (r = 0; r < sizeof ratios / sizeof ratios[0]; r++)
    {
        void *state = open_resampler(quality, 1.0);
        size_t frames;
        fill_constant(input_buf, 32, 0.0f, 0.0f);
        frames = run_call(state, input_buf, 32, ratios[r],
                          output_buf, MAX_FRAMES);
        assert(frames > 0);
        for (i = 0; i < frames; i++)
            assert(output_buf[2 * i] == 0.0f && output_buf[2 * i + 1] == 0.0f);
        sinc_resampler.free(state);
    }
}

/* Silence stays exact silence on every quality, at several ratios,
 * including after a ratio change between calls. */
static void check_silence(enum resampler_quality quality)
{
    static const double ratios[] = {0.5, 1.0, 1.5, 2.0, 4.0};
    void *state = open_resampler(quality, 1.0);
    size_t r, i;
    prime(state, 0.0f, 0.0f);
    for (r = 0; r < sizeof ratios / sizeof ratios[0]; r++)
    {
        size_t frames;
        fill_constant(input_buf, 37, 0.0f, 0.0f);
        frames = run_call(state, input_buf, 37, ratios[r],
                          output_buf, MAX_FRAMES);
        assert(frames > 0);
        for (i = 0; i < frames; i++)
            assert(output_buf[2 * i] == 0.0f && output_buf[2 * i + 1] == 0.0f);
    }
    sinc_resampler.free(state);
}

/* DC through a primed instance: ratio 1 repeats one phase, so every
 * steady output is bit-identical; other ratios visit several phases
 * (ratio 1.5 also exercises Kaiser subphase interpolation) and must
 * stay within DC_TOL.  Right = -0.5 * left input scales exactly. */
static void check_dc(enum resampler_quality quality, double bandwidth)
{
    static const double ratios[] = {1.0, 2.0, 0.5, 1.5};
    void *state = open_resampler(quality, bandwidth);
    size_t r, i;
    prime(state, 0.5f, -0.25f);
    for (r = 0; r < sizeof ratios / sizeof ratios[0]; r++)
    {
        size_t frames;
        fill_constant(input_buf, 41, 0.5f, -0.25f);
        frames = run_call(state, input_buf, 41, ratios[r],
                          output_buf, MAX_FRAMES);
        assert(frames > 0);
        for (i = 0; i < frames; i++)
        {
            float left  = output_buf[2 * i];
            float right = output_buf[2 * i + 1];
            assert(fabsf(left - 0.5f) <= DC_TOL);
            assert(fabsf(right + 0.25f) <= DC_TOL / 2);
            assert(right == -0.5f * left);
            if (ratios[r] == 1.0 && i > 0)
            {
                assert(left == output_buf[0]);
                assert(right == output_buf[1]);
            }
        }
    }
    sinc_resampler.free(state);
}

/* A zeroed channel stays exactly zero whatever the other channel does,
 * and the driven channel produces non-zero output. */
static void check_channel_isolation(enum resampler_quality quality)
{
    size_t i;
    void *state;
    size_t frames;
    int left_nonzero, right_nonzero;

    state = open_resampler(quality, 1.0);
    prime(state, 0.0f, 0.0f);
    fill_pattern(input_buf, 64);
    for (i = 0; i < 64; i++)
        input_buf[2 * i + 1] = 0.0f;
    frames = run_call(state, input_buf, 64, 2.0, output_buf, MAX_FRAMES);
    left_nonzero = 0;
    for (i = 0; i < frames; i++)
    {
        assert(output_buf[2 * i + 1] == 0.0f);
        if (output_buf[2 * i] != 0.0f)
            left_nonzero = 1;
    }
    assert(left_nonzero);
    sinc_resampler.free(state);

    state = open_resampler(quality, 1.0);
    prime(state, 0.0f, 0.0f);
    fill_pattern(input_buf, 64);
    for (i = 0; i < 64; i++)
        input_buf[2 * i] = 0.0f;
    frames = run_call(state, input_buf, 64, 0.5, output_buf, MAX_FRAMES);
    right_nonzero = 0;
    for (i = 0; i < frames; i++)
    {
        assert(output_buf[2 * i] == 0.0f);
        if (output_buf[2 * i + 1] != 0.0f)
            right_nonzero = 1;
    }
    assert(right_nonzero);
    sinc_resampler.free(state);
}

/* Scaling a dyadic input by 2 (or negating it) scales every output
 * exactly: each product and partial sum is merely re-exponented or
 * sign-flipped, and both instances share the same carried phase. */
static void check_linearity(enum resampler_quality quality)
{
    float scaled[MAX_FRAMES * 2];
    float negated[MAX_FRAMES * 2];
    float reference[MAX_FRAMES * 2];
    size_t frames, i;
    void *state;

    fill_pattern(input_buf, 64);

    state = open_resampler(quality, 1.0);
    prime(state, 0.0f, 0.0f);
    frames = run_call(state, input_buf, 64, 1.5, reference, MAX_FRAMES);
    sinc_resampler.free(state);

    for (i = 0; i < 64 * 2; i++)
        scaled[i] = 2.0f * input_buf[i];
    state = open_resampler(quality, 1.0);
    prime(state, 0.0f, 0.0f);
    assert(run_call(state, scaled, 64, 1.5, output_buf, MAX_FRAMES) == frames);
    for (i = 0; i < frames * 2; i++)
        assert(output_buf[i] == 2.0f * reference[i]);
    sinc_resampler.free(state);

    for (i = 0; i < 64 * 2; i++)
        negated[i] = -input_buf[i];
    state = open_resampler(quality, 1.0);
    prime(state, 0.0f, 0.0f);
    assert(run_call(state, negated, 64, 1.5, output_buf, MAX_FRAMES) == frames);
    for (i = 0; i < frames * 2; i++)
        assert(output_buf[i] == -reference[i]);
    sinc_resampler.free(state);

    /* The input buffer is read-only for the driver. */
    state = open_resampler(quality, 1.0);
    prime(state, 0.0f, 0.0f);
    run_call(state, input_buf, 64, 1.5, output_buf, MAX_FRAMES);
    sinc_resampler.free(state);
    {
        float expect[MAX_FRAMES * 2];
        fill_pattern(expect, 64);
        assert(!memcmp(input_buf, expect, 64 * 2 * sizeof(float)));
    }
}

/* One call vs. many calls (including a zero-frame call) over the same
 * primed state must be bit-identical in total and in every sample. */
static void check_split_equivalence(enum resampler_quality quality, double ratio)
{
    static const size_t chunks[] = {1, 0, 7, 1, 16, 0, 39};
    void *state = open_resampler(quality, 1.0);
    size_t whole, total = 0, consumed = 0, k, i;
    float *cursor = output_buf2;

    fill_pattern(input_buf, 64);

    prime(state, 0.0f, 0.0f);
    whole = run_call(state, input_buf, 64, ratio, output_buf, MAX_FRAMES);
    sinc_resampler.free(state);

    state = open_resampler(quality, 1.0);
    prime(state, 0.0f, 0.0f);
    for (k = 0; k < sizeof chunks / sizeof chunks[0]; k++)
    {
        size_t got;
        if (!chunks[k])
        {
            float sentinel = 777.0f;
            struct resampler_data data;
            data.data_in       = input_buf + 2 * consumed;
            data.data_out      = &sentinel;
            data.input_frames  = 0;
            data.output_frames = 9999;
            data.ratio         = ratio;
            sinc_resampler.process(state, &data);
            assert(data.output_frames == 0 && sentinel == 777.0f);
            continue;
        }
        got = run_call(state, input_buf + 2 * consumed, chunks[k], ratio,
                       cursor, MAX_FRAMES);
        cursor += 2 * got;
        total += got;
        consumed += chunks[k];
    }
    assert(consumed == 64);
    sinc_resampler.free(state);

    assert(total == whole);
    for (i = 0; i < whole * 2; i++)
        assert(output_buf2[i] == output_buf[i]);
}

static void check_filters(void)
{
    extern double (*const filter_sinc)(double);
    extern int (*const filter_paeth)(int, int, int);
    extern double (*const filter_besseli0)(double);
    extern double (*const filter_kaiser)(double, double);
    extern double (*const filter_lanczos)(double);
    extern uint32_t (*const math_next_pow2)(uint32_t);
    extern uint32_t (*const math_prev_pow2)(uint32_t);

    assert(filter_sinc(0.0) == 1.0);
    assert(fabs(filter_sinc(1.0) - 0.8414709848078965) < 1e-12);
    assert(filter_paeth(0, 0, 0) == 0);
    assert(filter_paeth(100, 50, 20) == 100);
    assert(filter_paeth(0, 100, 50) == 50);
    assert(filter_paeth(10, 20, 30) == 10);
    assert(filter_besseli0(0.0) == 1.0);
    assert(fabs(filter_besseli0(1.0) - 1.2660658777520084) < 1e-9);
    assert(filter_kaiser(1.0, 5.0) == 1.0);
    assert(fabs(filter_kaiser(0.0, 1.0) - filter_besseli0(1.0)) < 1e-12);
    assert(filter_lanczos(0.0) == 1.0);
    assert(fabs(filter_lanczos(0.5) - 0.6366197723675813) < 1e-12);
    assert(math_next_pow2(0) == 0 && math_next_pow2(1) == 1);
    assert(math_next_pow2(3) == 4 && math_next_pow2(5) == 8);
    assert(math_prev_pow2(0) == 0 && math_prev_pow2(1) == 1);
    assert(math_prev_pow2(3) == 2 && math_prev_pow2(5) == 4 && math_prev_pow2(8) == 8);
}

int main(void)
{
    check_filters();
    static const enum resampler_quality qualities[] = {
        RESAMPLER_QUALITY_DONTCARE, RESAMPLER_QUALITY_LOWEST,
        RESAMPLER_QUALITY_LOWER, RESAMPLER_QUALITY_NORMAL,
        RESAMPLER_QUALITY_HIGHER, RESAMPLER_QUALITY_HIGHEST,
    };
    static const double bandwidths[] = {0.25, 0.5, 1.0, 2.0};
    size_t q, b;

    check_subject_fields();
    check_frame_counts_fresh();
    check_frame_counts_chunked();

    /* Every quality enumerates its window path (Lanczos for
     * LOWEST/LOWER, Kaiser for the rest) at unit bandwidth. */
    for (q = 0; q < sizeof qualities / sizeof qualities[0]; q++)
    {
        check_fresh_silence(qualities[q]);
        check_silence(qualities[q]);
        check_dc(qualities[q], 1.0);
    }

    /* Bandwidth below 1 scales the cutoff and tap count; above 1 it
     * leaves the table unchanged.  Both must still settle on DC. */
    for (q = 0; q < sizeof qualities / sizeof qualities[0]; q++)
        for (b = 0; b < sizeof bandwidths / sizeof bandwidths[0]; b++)
            if (bandwidths[b] != 1.0)
                check_dc(qualities[q], bandwidths[b]);

    /* One Kaiser and one Lanczos quality for the value properties. */
    check_channel_isolation(RESAMPLER_QUALITY_NORMAL);
    check_channel_isolation(RESAMPLER_QUALITY_LOWER);
    check_linearity(RESAMPLER_QUALITY_NORMAL);
    check_linearity(RESAMPLER_QUALITY_HIGHER);
    check_linearity(RESAMPLER_QUALITY_LOWEST);
    check_split_equivalence(RESAMPLER_QUALITY_NORMAL, 1.5);
    check_split_equivalence(RESAMPLER_QUALITY_LOWER, 2.0);
    check_split_equivalence(RESAMPLER_QUALITY_HIGHEST, 0.5);

    /* A quality outside the enumerated windows is rejected, and
     * freeing NULL is a no-op. */
    assert(!sinc_resampler.init(NULL, 1.0, (enum resampler_quality)99, 0));
    sinc_resampler.free(NULL);

    /* SIMD mask bits select no other process path in this portable
     * build, but init must still succeed and free cleanly for both a
     * Kaiser (AVX-enabled) and a Lanczos quality. */
    {
        void *state = sinc_resampler.init(NULL, 1.0, RESAMPLER_QUALITY_HIGHER,
            RESAMPLER_SIMD_AVX | RESAMPLER_SIMD_SSE | RESAMPLER_SIMD_NEON);
        assert(state);
        sinc_resampler.free(state);
        state = sinc_resampler.init(NULL, 1.0, RESAMPLER_QUALITY_LOWEST,
            RESAMPLER_SIMD_AVX | RESAMPLER_SIMD_SSE | RESAMPLER_SIMD_NEON);
        assert(state);
        sinc_resampler.free(state);
    }
    /* The next mask-0 init restores the C process pointer regardless
     * of what a mask selected, so value checks stay on one path. */
    {
        void *state = open_resampler(RESAMPLER_QUALITY_NORMAL, 1.0);
        sinc_resampler.free(state);
    }

    /* Allocation failure at either allocation rejects init without a
     * usable handle; freeing those NULLs is safe. */
    {
        void *state;
        deny_calloc = 1;
        state = sinc_resampler.init(NULL, 1.0, RESAMPLER_QUALITY_NORMAL, 0);
        assert(!state);
        sinc_resampler.free(state);
        deny_calloc = 0;

        deny_malloc = 1;
        state = sinc_resampler.init(NULL, 1.0, RESAMPLER_QUALITY_NORMAL, 0);
        assert(!state);
        sinc_resampler.free(state);
        deny_malloc = 0;
    }

    return 0;
}
