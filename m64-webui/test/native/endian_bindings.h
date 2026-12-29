#include <retro_endianness.h>

/* On non-x86 targets these helpers are real functions; taking their
 * addresses in the instrumented rhash unit lets tests call them directly.
 * On x86 and MSVC they are macros and there is nothing to bind. */
#if !defined(MSB_FIRST) && !defined(__x86_64) && !defined(__i386) && !defined(_M_IX86) && !defined(_M_X64)
uint8_t (*const endian_is_little)(void) = is_little_endian;
uint64_t (*const endian_swap_big64)(uint64_t) = swap_if_big64;
uint32_t (*const endian_swap_big32)(uint32_t) = swap_if_big32;
uint64_t (*const endian_swap_little64)(uint64_t) = swap_if_little64;
uint32_t (*const endian_swap_little32)(uint32_t) = swap_if_little32;
uint16_t (*const endian_swap_big16)(uint16_t) = swap_if_big16;
uint16_t (*const endian_swap_little16)(uint16_t) = swap_if_little16;
void (*const endian_store32be)(uint32_t *, uint32_t) = store32be;
uint32_t (*const endian_load32be)(const uint32_t *) = load32be;
#endif
