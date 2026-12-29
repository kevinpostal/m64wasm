#include <features/features_cpu.h>

#include <assert.h>
#include <stdint.h>
#include <string.h>

#if defined(__linux__)
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>
#endif

#if defined(__linux__) && (defined(__x86_64__) || defined(__i386__) || \
        defined(__i486__) || defined(__i686__))
#include <cpuid.h>
#endif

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

#if defined(__linux__) && defined(_SC_NPROCESSORS_ONLN)
static void check_core_amount_sysconf(void)
{
    /* Independent oracle for the sysconf branch (features_cpu.c
     * cpu_features_get_core_amount, _SC_NPROCESSORS_ONLN arm):
     * the result must equal sysconf() sampled around the call, or
     * 1 if sysconf reports <= 0.  The error arm (ret <= 0) cannot
     * be driven through the public API on Linux. */
    for (int i = 0; i < REPEATS; ++i) {
        long before = sysconf(_SC_NPROCESSORS_ONLN);
        unsigned cores = cpu_features_get_core_amount();
        long after = sysconf(_SC_NPROCESSORS_ONLN);
        if (before == after) {
            unsigned expected = before > 0 ? (unsigned)before : 1;
            assert(cores == expected);
        }
    }
}
#endif

#if defined(__linux__) && (defined(__x86_64__) || defined(__i386__) || \
        defined(__i486__) || defined(__i686__))
/* x86_cpuid is a non-static helper in features_cpu.c, compiled only
 * for CPU_X86 && !__MACH__; this declaration is Linux-x86 only. */
void x86_cpuid(int func, int flags[4]);

static void expect_feature(uint64_t mask, uint64_t bit, int present)
{
    assert(present ? (mask & bit) != 0 : (mask & bit) == 0);
}

static void check_cpu_features_x86_oracle(void)
{
    /* Independent oracle via <cpuid.h>: every simple leaf-1/extended
     * bit must map to exactly the RETRO_SIMD_* bit the production
     * CPU_X86 arm sets for it, and the production x86_cpuid()
     * register shuffle must agree with __get_cpuid_count().
     * Both directions are asserted for the *current* host, so this
     * catches a wrong bit number or swapped register without
     * assuming which features this CPU has (CI misses are the
     * opposite edges of these same host-fixed tests). */
    uint64_t mask = cpu_features_get();
    unsigned eax, ebx, ecx, edx;
    unsigned max_leaf, leaf1_ecx, leaf1_edx;
    int vendor_is_intel;

    __get_cpuid_count(0, 0, &eax, &ebx, &ecx, &edx);
    max_leaf = eax;
    assert(max_leaf >= 1);
    vendor_is_intel = (ebx == 0x756e6547u && ecx == 0x6c65746eu &&
                       edx == 0x49656e69u);

    __get_cpuid_count(1, 0, &eax, &ebx, &ecx, &edx);
    leaf1_ecx = ecx;
    leaf1_edx = edx;

    /* x86_cpuid leaf 1 agrees register-for-register with cpuid.h. */
    {
        int flags[4];
        x86_cpuid(1, flags);
        assert((unsigned)flags[0] == eax);
        assert((unsigned)flags[1] == ebx);
        assert((unsigned)flags[2] == ecx);
        assert((unsigned)flags[3] == edx);
    }

    expect_feature(mask, RETRO_SIMD_CMOV,   (leaf1_edx >> 15) & 1u);
    expect_feature(mask, RETRO_SIMD_MMX,    (leaf1_edx >> 23) & 1u);
    expect_feature(mask, RETRO_SIMD_SSE,    (leaf1_edx >> 25) & 1u);
    expect_feature(mask, RETRO_SIMD_SSE2,   (leaf1_edx >> 26) & 1u);
    expect_feature(mask, RETRO_SIMD_SSE3,   (leaf1_ecx >> 0) & 1u);
    expect_feature(mask, RETRO_SIMD_SSSE3,  (leaf1_ecx >> 9) & 1u);
    expect_feature(mask, RETRO_SIMD_SSE4,   (leaf1_ecx >> 19) & 1u);
    expect_feature(mask, RETRO_SIMD_SSE42,  (leaf1_ecx >> 20) & 1u);
    expect_feature(mask, RETRO_SIMD_POPCNT, (leaf1_ecx >> 23) & 1u);
    expect_feature(mask, RETRO_SIMD_AES,    (leaf1_ecx >> 25) & 1u);
    /* SSE implies MMXEXT in the production arm (same test sets both). */
    if (mask & RETRO_SIMD_SSE)
        assert((mask & RETRO_SIMD_MMXEXT) != 0);
    expect_feature(mask, RETRO_SIMD_MOVBE,
                   vendor_is_intel && ((leaf1_ecx >> 22) & 1u));

    /* AVX needs the OSXSAVE+AVX bits; the converse also needs the
     * production xgetbv(XCR0) check, so only the implications that
     * hold regardless of XCR0 are asserted here. */
    if ((leaf1_ecx & ((1u << 27) | (1u << 28))) != ((1u << 27) | (1u << 28)))
        assert((mask & RETRO_SIMD_AVX) == 0);
    if (mask & RETRO_SIMD_AVX)
        assert((leaf1_ecx & ((1u << 27) | (1u << 28))) ==
               ((1u << 27) | (1u << 28)));

    /* AVX2: only one direction is sound.  Production reaches leaf 7
     * through x86_cpuid(), whose asm declares ECX output-only and
     * never initializes it to subleaf 0, so the EBX it reads back
     * is for an indeterminate subleaf -- not necessarily the
     * subleaf-0 EBX __get_cpuid_count(7, 0, ...) returns.  Hence no
     * AVX2 equivalence is asserted here (and the CI 728/802 misses
     * do not prove the host lacks AVX2); the sole sound claim is
     * that without leaf 7 support production cannot set AVX2. */
    if (max_leaf < 7)
        assert((mask & RETRO_SIMD_AVX2) == 0);

    /* Extended leaves only OR into MMX/MMXEXT. */
    {
        int flags[4];
        unsigned max_ext;
        x86_cpuid(0x80000000, flags);
        max_ext = (unsigned)flags[0];
        if (max_ext >= 0x80000001u) {
            unsigned ext_edx;
            int ext_flags[4];
            __get_cpuid_count(0x80000001u, 0, &eax, &ebx, &ecx, &ext_edx);
            x86_cpuid(0x80000001, ext_flags);
            assert((unsigned)ext_flags[3] == ext_edx);
            expect_feature(mask, RETRO_SIMD_MMX,
                           ((leaf1_edx >> 23) & 1u) ||
                           ((ext_edx >> 23) & 1u));
            expect_feature(mask, RETRO_SIMD_MMXEXT,
                           ((leaf1_edx >> 25) & 1u) ||
                           ((ext_edx >> 22) & 1u));
        }
    }

    /* The x86 arm never sets ARM/console bits; their strlcat tail
     * lines are unreachable on Linux x86_64 by construction. */
    assert((mask & (RETRO_SIMD_NEON | RETRO_SIMD_VFPV3 |
                    RETRO_SIMD_VFPV4 | RETRO_SIMD_ASIMD |
                    RETRO_SIMD_VMX | RETRO_SIMD_VMX128 |
                    RETRO_SIMD_VFPU | RETRO_SIMD_PS)) == 0);
}
#endif

#if defined(__linux__) && !defined(__x86_64__) && !defined(__i386__) && \
    !defined(__i486__) && !defined(__i686__)
static void check_cpu_features_linux_nonx86(void)
{
    /* Independent /proc/cpuinfo oracle for the Linux !CPU_X86 arm
     * (check_arm_cpu_feature).  Absent from the clang18 x86_64
     * denominator; written for a Linux ARM/non-x86 variant.  The
     * production arm reads only the first "Features\t: " line and
     * substring-matches each feature name in it. */
    char line[1024];
    int have_features = 0;
    int has_neon = 0, has_vfpv3 = 0, has_vfpv4 = 0, has_asimd = 0;
    FILE *fp = fopen("/proc/cpuinfo", "r");
    uint64_t mask;

    if (fp) {
        while (fgets(line, sizeof(line), fp) != NULL) {
            if (strncmp(line, "Features\t: ", 11) == 0) {
                have_features = 1;
                has_neon  = strstr(line + 11, "neon") != NULL;
                has_vfpv3 = strstr(line + 11, "vfpv3") != NULL;
                has_vfpv4 = strstr(line + 11, "vfpv4") != NULL;
                has_asimd = strstr(line + 11, "asimd") != NULL;
                break;
            }
        }
        (void)fclose(fp);
    }

    mask = cpu_features_get();
    /* This arm sets no bits other than these four. */
    assert((mask & ~(uint64_t)(RETRO_SIMD_NEON | RETRO_SIMD_VFPV3 |
                                RETRO_SIMD_VFPV4 | RETRO_SIMD_ASIMD)) == 0);
    if (!have_features) {
        assert((mask & (RETRO_SIMD_NEON | RETRO_SIMD_VFPV3 |
                        RETRO_SIMD_VFPV4 | RETRO_SIMD_ASIMD)) == 0);
        return;
    }
    {
        /* Reuse the same equivalence style as the x86 oracle. */
        assert(has_neon ? (mask & RETRO_SIMD_NEON) != 0 :
                          (mask & RETRO_SIMD_NEON) == 0);
        assert(has_vfpv3 ? (mask & RETRO_SIMD_VFPV3) != 0 :
                            (mask & RETRO_SIMD_VFPV3) == 0);
        assert(has_vfpv4 ? (mask & RETRO_SIMD_VFPV4) != 0 :
                            (mask & RETRO_SIMD_VFPV4) == 0);
        assert(has_asimd ? (mask & RETRO_SIMD_ASIMD) != 0 :
                            (mask & RETRO_SIMD_ASIMD) == 0);
#if defined(__ARM_NEON__)
        if (has_asimd)
            assert((mask & RETRO_SIMD_NEON) != 0);
#endif
    }
}
#endif

#if defined(__linux__) && !defined(_SC_NPROCESSORS_ONLN)
static uint32_t parse_sysfs_cpulist_mask(const char *path)
{
    /* Mask semantics of the production cpulist parser: comma items,
     * inclusive ranges, CPUs >= 32 ignored, unreadable file = 0. */
    char buf[4096];
    char *p;
    uint32_t mask = 0;
    FILE *fp = fopen(path, "r");

    if (!fp)
        return 0;
    if (!fgets(buf, sizeof(buf), fp)) {
        (void)fclose(fp);
        return 0;
    }
    (void)fclose(fp);

    p = buf;
    while (*p != '\0' && *p != '\n') {
        char *end;
        long start = strtol(p, &end, 10);
        long finish = start;
        long v;
        if (end == p)
            break;
        p = end;
        if (*p == '-') {
            finish = strtol(p + 1, &end, 10);
            if (end == p + 1)
                break;
            p = end;
        }
        for (v = start; v <= finish; ++v) {
            if ((unsigned long)v < 32)
                mask |= (uint32_t)(1U << (unsigned)v);
        }
        if (*p == ',')
            ++p;
        else
            break;
    }
    return mask;
}

static void check_core_amount_cpulist(void)
{
    /* Oracle for the __linux__ && !_SC_NPROCESSORS_ONLN arm:
     * popcount(present & possible), or 1 when that is 0.  Not
     * compiled on glibc/musl Linux (which define the sysconf
     * macro) nor on macOS. */
    uint32_t present = parse_sysfs_cpulist_mask(
        "/sys/devices/system/cpu/present");
    uint32_t possible = parse_sysfs_cpulist_mask(
        "/sys/devices/system/cpu/possible");
    unsigned amount = (unsigned)__builtin_popcount(present & possible);
    unsigned expected = amount == 0 ? 1 : amount;
    assert(cpu_features_get_core_amount() == expected);
}
#endif

#if defined(__linux__)
static void check_timers_interleaved(void)
{
    /* Both Linux timers read CLOCK_MONOTONIC.  Alternate them with
     * feature/core queries: neither timer may go backwards, and
     * each perf sample (ns) must lie between the bracketing
     * microsecond samples (1us slack for (nsec+500)/1000 rounding,
     * as in check_timers_agree).  The clock-failure arms of both
     * timers are not drivable via the public API on Linux. */
    retro_time_t prev_usec = cpu_features_get_time_usec();
    retro_perf_tick_t prev_perf = cpu_features_get_perf_counter();
    assert(prev_usec > 0);
    assert(prev_perf > 0);

    for (int i = 0; i < REPEATS * 4; ++i) {
        retro_time_t before = cpu_features_get_time_usec();
        uint64_t perf_usec =
            (uint64_t)cpu_features_get_perf_counter() / 1000;
        retro_time_t after = cpu_features_get_time_usec();
        retro_time_t now_usec;
        retro_perf_tick_t now_perf;
        (void)cpu_features_get();
        (void)cpu_features_get_core_amount();
        now_usec = cpu_features_get_time_usec();
        now_perf = cpu_features_get_perf_counter();
        assert(perf_usec + 1 >= (uint64_t)before);
        assert(perf_usec <= (uint64_t)after);
        assert(now_usec >= prev_usec);
        assert(now_perf >= prev_perf);
        prev_usec = now_usec;
        prev_perf = now_perf;
    }
}
#endif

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
    check_timers_interleaved();
#endif
#if defined(__linux__) && defined(_SC_NPROCESSORS_ONLN)
    check_core_amount_sysconf();
#endif
#if defined(__linux__) && !defined(_SC_NPROCESSORS_ONLN)
    check_core_amount_cpulist();
#endif
#if defined(__linux__) && (defined(__x86_64__) || defined(__i386__) || \
        defined(__i486__) || defined(__i686__))
    check_cpu_features_x86_oracle();
#endif
#if defined(__linux__) && !defined(__x86_64__) && !defined(__i386__) && \
    !defined(__i486__) && !defined(__i686__)
    check_cpu_features_linux_nonx86();
#endif
    /* Feature detection and timings are still stable afterwards. */
    check_cpu_features();
    return 0;
}
