#include <features/features_cpu.h>

#include <assert.h>
#include <stdint.h>
#include <string.h>

/*
 * Host-dependent detection is only checked through invariants that hold
 * for every host: a feature mask must be non-empty, use only defined
 * RETRO_SIMD_* bits, and be stable across repeated calls (the
 * implementation keeps no cache, so stability also proves the queries
 * are repeatable).  No specific host feature bit is ever asserted.
 *
 * Timer ordering is variant-specific.  On Linux both timers read
 * CLOCK_MONOTONIC (nanoseconds and microseconds), so readings are
 * non-decreasing and one timer can be bracketed by the other.  On
 * __MACH__, ra_clock_gettime() in features_cpu.c ignores its clock
 * argument and uses gettimeofday(), so both Mach timers are
 * wall-clock readings that can step backwards (NTP or manual clock
 * changes); no ordering is asserted there.  On other variants the
 * relation does not hold either (e.g. rdtsc), so it is not asserted.
 */

enum { REPEATS = 16 };

/* Every RETRO_SIMD_* bit defined by libretro.h (bits 0 through 21). */
#define KNOWN_SIMD_BITS \
    (RETRO_SIMD_SSE | RETRO_SIMD_SSE2 | RETRO_SIMD_VMX | RETRO_SIMD_VMX128 | \
     RETRO_SIMD_AVX | RETRO_SIMD_NEON | RETRO_SIMD_SSE3 | RETRO_SIMD_SSSE3 | \
     RETRO_SIMD_MMX | RETRO_SIMD_MMXEXT | RETRO_SIMD_SSE4 | RETRO_SIMD_SSE42 | \
     RETRO_SIMD_AVX2 | RETRO_SIMD_VFPU | RETRO_SIMD_PS | RETRO_SIMD_AES | \
     RETRO_SIMD_VFPV3 | RETRO_SIMD_VFPV4 | RETRO_SIMD_POPCNT | \
     RETRO_SIMD_MOVBE | RETRO_SIMD_CMOV | RETRO_SIMD_ASIMD)

static void check_cpu_features(void)
{
    uint64_t mask = cpu_features_get();
    assert(mask != 0);
    assert((mask & ~KNOWN_SIMD_BITS) == 0);

    for (int i = 0; i < REPEATS; ++i) {
        /* Interleave the other queries: their results must not
         * perturb the (uncached, re-queried) feature mask. */
        (void)cpu_features_get_core_amount();
        (void)cpu_features_get_time_usec();
        (void)cpu_features_get_perf_counter();
        assert(cpu_features_get() == mask);
    }
}

static void check_core_amount(void)
{
    unsigned cores = cpu_features_get_core_amount();
    /* No upper bound is asserted: sysconf(_SC_NPROCESSORS_ONLN)
     * has no portable maximum core count. */
    assert(cores >= 1);

    for (int i = 0; i < REPEATS; ++i)
        assert(cpu_features_get_core_amount() == cores);
}

static void check_time_usec(void)
{
    retro_time_t previous = cpu_features_get_time_usec();
    assert(previous > 0);

    for (int i = 0; i < REPEATS * 4; ++i) {
        retro_time_t now = cpu_features_get_time_usec();
#if defined(__linux__)
        /* CLOCK_MONOTONIC never steps backwards.  Mach uses
         * gettimeofday() (wall clock), so no ordering there. */
        assert(now >= previous);
#endif
        previous = now;
    }
    (void)previous;
    assert(previous > 0);
}

static void check_perf_counter(void)
{
    retro_perf_tick_t previous = cpu_features_get_perf_counter();
#if defined(__linux__) || defined(__MACH__)
    /* Linux: monotonic-clock nanoseconds since boot.  Mach:
     * wall-clock nanoseconds since the epoch (gettimeofday()
     * wrapper).  Both are positive. */
    assert(previous > 0);
#endif

    for (int i = 0; i < REPEATS * 4; ++i) {
        retro_perf_tick_t now = cpu_features_get_perf_counter();
#if defined(__linux__)
        /* Mach's gettimeofday() wall clock can step backwards. */
        assert(now >= previous);
#endif
        previous = now;
    }
    (void)previous;
}

#if defined(__linux__)
static void check_timers_agree(void)
{
    /* Both timers read CLOCK_MONOTONIC on Linux.  Sample the
     * microsecond clock, then the nanosecond counter, then the
     * microsecond clock again: the counter sample lies between the
     * two microsecond samples in real time, regardless of any
     * scheduling delay between calls.  The 1us slack on the lower
     * bound covers get_time_usec()'s rounding of nanoseconds to
     * microseconds ((nsec + 500) / 1000) versus the counter's
     * truncating division.  Mach is excluded: its wall-clock
     * timers can step between samples, so bracketing is invalid. */
    for (int i = 0; i < REPEATS; ++i) {
        retro_time_t before = cpu_features_get_time_usec();
        uint64_t perf_usec =
            (uint64_t)cpu_features_get_perf_counter() / 1000;
        retro_time_t after = cpu_features_get_time_usec();
        assert(perf_usec + 1 >= (uint64_t)before);
        assert(perf_usec <= (uint64_t)after);
    }
}
#endif

int main(void)
{
    extern void (*const timer_sleep)(unsigned);
    timer_sleep(0);
    timer_sleep(1);
    check_cpu_features();
    check_core_amount();
    check_time_usec();
    check_perf_counter();
#if defined(__linux__)
    check_timers_agree();
#endif
    /* Feature detection and timings are still stable afterwards. */
    check_cpu_features();
    return 0;
}
