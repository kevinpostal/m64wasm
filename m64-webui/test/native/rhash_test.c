#include <assert.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include <rhash.h>
#include <streams/file_stream.h>
#include <vfs/vfs_implementation.h>

/* Supplemental direct checks of the static SHA-1 helpers.  rhash.h
 * exposes only SHA1Context and sha1_calculate -- there is no public
 * init/update/final API -- so the helpers are reached by including
 * the production translation unit in this test TU under renamed
 * exported symbols.  This copy is test-only: it proves the
 * NULL-context and corrupted-context behavior (it crashes if the
 * guards in rhash.c are removed) but earns no coverage on the
 * instrumented rhash target; only sha1_calculate paths do.  Define
 * RHASH_TEST_NO_DIRECT_COPY to compile the direct checks out. */
#ifndef RHASH_TEST_NO_DIRECT_COPY
#define sha256_hash rhash_direct_sha256_hash
#define crc32_adjust rhash_direct_crc32_adjust
#define crc32_calculate rhash_direct_crc32_calculate
#define sha1_calculate rhash_direct_sha1_calculate
#define djb2_calculate rhash_direct_djb2_calculate
#include "../../code/src/libretro-common/hash/rhash.c"
#undef sha256_hash
#undef crc32_adjust
#undef crc32_calculate
#undef sha1_calculate
#undef djb2_calculate
#undef LSL32
#undef LSR32
#undef ROR32
#undef SHA1CircularShift
#endif

/* Read-failure seam for sha1_calculate, via the public VFS interface
 * (the file_stream_test precedent): install an interface whose only
 * callback is the failing read below, so opens/closes fall back to
 * the real implementation while reads can be made to return -1.
 * fail_at_read is the 1-based read call to fail, 0 = never.  The
 * buffered VFS read never returns < 0 on its own (a directory reads
 * as EOF), which is why this seam exists. */
static int fail_at_read;
static int read_count;

static int64_t rhash_failing_read(struct retro_vfs_file_handle *stream,
      void *s, uint64_t len)
{
    read_count++;
    if (fail_at_read && read_count == fail_at_read)
        return -1;
    return retro_vfs_file_read_impl(
          (libretro_vfs_implementation_file *)stream, s, len);
}

static void install_failing_read_vfs(void)
{
    static struct retro_vfs_interface iface;
    struct retro_vfs_interface_info info;

    memset(&iface, 0, sizeof iface);
    iface.read = rhash_failing_read;
    info.required_interface_version = FILESTREAM_REQUIRED_VFS_VERSION;
    info.iface = &iface;
    filestream_vfs_init(&info);
}

static void restore_default_vfs(void)
{
    struct retro_vfs_interface_info info;

    info.required_interface_version = FILESTREAM_REQUIRED_VFS_VERSION;
    info.iface = NULL;
    filestream_vfs_init(&info);
}

/* Defined (non-static) by rhash.c when HAVE_ZLIB is not set, but not
 * declared in rhash.h. The native registration must not define HAVE_ZLIB. */
uint32_t crc32_calculate(const uint8_t *data, size_t length);
uint32_t crc32_adjust(uint32_t checksum, uint8_t input);

/* MD5_Init/MD5_Update/MD5_Final are declared in rhash.h but have no
 * definition anywhere in this tree's rhash.c, so they cannot be called. */

#if !defined(MSB_FIRST) && !defined(__x86_64) && !defined(__i386) && !defined(_M_IX86) && !defined(_M_X64)
static uint64_t bswap64(uint64_t v)
{
    return __builtin_bswap64(v);
}

static void check_endian_helpers(void)
{
    extern uint8_t (*const endian_is_little)(void);
    extern uint64_t (*const endian_swap_big64)(uint64_t);
    extern uint32_t (*const endian_swap_big32)(uint32_t);
    extern uint64_t (*const endian_swap_little64)(uint64_t);
    extern uint32_t (*const endian_swap_little32)(uint32_t);
    extern uint16_t (*const endian_swap_big16)(uint16_t);
    extern uint16_t (*const endian_swap_little16)(uint16_t);
    extern void (*const endian_store32be)(uint32_t *, uint32_t);
    extern uint32_t (*const endian_load32be)(const uint32_t *);

    const int little = endian_is_little() != 0;
    assert(endian_swap_big64(0x0123456789abcdefULL) ==
           (little ? 0x0123456789abcdefULL : bswap64(0x0123456789abcdefULL)));
    assert(endian_swap_little64(0x0123456789abcdefULL) ==
           (little ? bswap64(0x0123456789abcdefULL) : 0x0123456789abcdefULL));
    assert(endian_swap_big32(0x89abcdefu) == (little ? 0x89abcdefu : __builtin_bswap32(0x89abcdefu)));
    assert(endian_swap_little32(0x89abcdefu) == (little ? __builtin_bswap32(0x89abcdefu) : 0x89abcdefu));
    assert(endian_swap_big16(0xbeefu) == (little ? 0xbeefu : (uint16_t)__builtin_bswap16(0xbeefu)));
    assert(endian_swap_little16(0xbeefu) == (little ? (uint16_t)__builtin_bswap16(0xbeefu) : 0xbeefu));
    uint32_t word = 0;
    endian_store32be(&word, 0x01020304u);
    assert(endian_load32be(&word) == 0x01020304u);
}
#endif

static void check_sha256(const uint8_t *data, size_t len, const char *expected)
{
    char out[65];

    memset(out, 0xff, sizeof out);
    sha256_hash(out, data, len);
    assert(strlen(out) == 64);
    assert(strcmp(out, expected) == 0);
}

/* Write @len bytes to a fresh temp file, SHA-1 it through the public
 * file-based API, and remove the file. */
static void check_sha1_file(const uint8_t *data, size_t len, const char *expected)
{
    char path[] = "/tmp/m64_rhash_test_XXXXXX";
    char out[41];
    int fd = mkstemp(path);

    assert(fd >= 0);
    assert(write(fd, data, len) == (ssize_t)len);
    assert(close(fd) == 0);
    memset(out, 0xff, sizeof out);
    assert(sha1_calculate(path, out) == 0);
    assert(strlen(out) == 40);
    assert(strcmp(out, expected) == 0);
    assert(unlink(path) == 0);
}

static void check_sha1_len(size_t len, const char *expected)
{
    uint8_t buf[128];

    assert(len <= sizeof buf);
    memset(buf, 'a', len);
    check_sha1_file(buf, len, expected);
}

static void test_sha256(void)
{
    static const uint8_t a57[] =
       "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq";
    uint8_t buf[128];

    /* Standard vectors (FIPS 180 examples / RFC 4634). The lengths around
     * 55/56 and 63/64/65 and 119/120 drive both padding paths in
     * sha256_final and the block-boundary loop in sha256_chunk. */
    check_sha256((const uint8_t *)"", 0,
       "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    check_sha256((const uint8_t *)"abc", 3,
       "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    check_sha256(a57, sizeof a57 - 1,
       "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1");
    check_sha256(
       (const uint8_t *)"The quick brown fox jumps over the lazy dog", 43,
       "d7a8fbb307d7809469ca9abcb0082e4f8d5651e46d3cdb762d02d0bf37c9e592");

    memset(buf, 'a', sizeof buf);
    check_sha256(buf, 55,
       "9f4390f8d30c2dd92ec9f095b65e2b9ae9b0a925a5258e241c9f1e910f734318");
    check_sha256(buf, 56,
       "b35439a4ac6f0948b6d6f9e3c6af0f5f590ce20f1bde7090ef7970686ec6738a");
    check_sha256(buf, 57,
       "f13b2d724659eb3bf47f2dd6af1accc87b81f09f59f2b75e5c0bed6589dfe8c6");
    check_sha256(buf, 63,
       "7d3e74a05d7db15bce4ad9ec0658ea98e3f06eeecf16b4c6fff2da457ddc2f34");
    check_sha256(buf, 64,
       "ffe054fe7ae0cb6dc65c3af9b61d5209f439851db43d0ba5997337df154668eb");
    check_sha256(buf, 65,
       "635361c48bb9eab14198e76ea8ab7f1a41685d6ad62aa9146d301d4f17eb0ae0");
    check_sha256(buf, 119,
       "31eba51c313a5c08226adf18d4a359cfdfd8d2e816b13f4af952f7ea6584dcfb");
    check_sha256(buf, 120,
       "2f3d335432c70b580af0e8e1b3674a7c020d683aa5f73aaaedfdc55af904c21c");

    /* Binary input including zero bytes is hashed by length, not as a
     * C string: one zero byte differs from the empty message above. */
    {
        uint8_t zeros[64] = {0};
        char empty[65], one[65];

        sha256_hash(empty, zeros, 0);
        sha256_hash(one, zeros, 1);
        assert(strcmp(empty,
           "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855") == 0);
        assert(strcmp(one,
           "6e340b9cffb37a989ca544e6bb780a2c78901d3fb33738768511a30617afa01d") == 0);
        assert(strcmp(empty, one) != 0);
    }
}

static void test_crc32(void)
{
    static const uint8_t digits[] = "123456789";
    uint8_t buf[256];
    size_t i, split;

    /* IEEE CRC-32 check values. */
    assert(crc32_calculate((const uint8_t *)"", 0) == 0x00000000u);
    assert(crc32_calculate((const uint8_t *)"123456789", 9) == 0xcbf43926u);
    assert(crc32_calculate((const uint8_t *)"abc", 3) == 0x352441c2u);
    assert(crc32_calculate(digits, 0) == 0x00000000u);

    for (i = 0; i < sizeof buf; i++)
        buf[i] = (uint8_t)i;
    /* Streaming equivalence: byte-at-a-time crc32_adjust from the ~0 seed,
     * inverted at the end, must match the one-shot result for every
     * split point, including empty prefix/suffix. */
    for (split = 0; split <= 9; split++)
    {
        uint32_t checksum = ~0u;
        size_t j;

        for (j = 0; j < split; j++)
            checksum = crc32_adjust(checksum, digits[j]);
        for (j = split; j < 9; j++)
            checksum = crc32_adjust(checksum, digits[j]);
        assert(~checksum == 0xcbf43926u);
    }

    /* Bytewise streaming over binary data (embedded zeros, 0xff). */
    {
        uint32_t checksum = ~0u;

        for (i = 0; i < sizeof buf; i++)
            checksum = crc32_adjust(checksum, buf[i]);
        assert(~checksum == crc32_calculate(buf, sizeof buf));
    }

    /* crc32_adjust on a zero checksum is one table step from the
     * published table entry for input 0. */
    assert(crc32_adjust(0, 0) == 0x00000000u);
    assert(~crc32_adjust(~0u, 0) ==
           crc32_calculate((const uint8_t *)"\0", 1));
}

static void test_sha1(void)
{
    char path[] = "/tmp/m64_rhash_missing_XXXXXX";
    char out[41];
    int fd;

    /* FIPS 180 / RFC 3174 vectors, via real temp files. Lengths 55/56 and
     * 63/64/65 drive both SHA1PadMessage paths and block processing. */
    check_sha1_len(0, "DA39A3EE5E6B4B0D3255BFEF95601890AFD80709");
    check_sha1_file((const uint8_t *)"abc", 3,
       "A9993E364706816ABA3E25717850C26C9CD0D89D");
    check_sha1_file(
       (const uint8_t *)"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq",
       56, "84983E441C3BD26EBAAE4AA1F95129E5E54670F1");
    /* 54/55: just-fitting final block (55 + 0x80 = 56, length fits in
     * bytes 56-63); 56/57: overflow into a second padding block;
     * 63/64/65: block boundary. 119/120 repeat 55/56 in the second
     * block. All verified against hashlib. */
    check_sha1_len(54, "B05D71C64979CB95FA74A33CDB31A40D258AE02E");
    check_sha1_len(55, "C1C8BBDC22796E28C0E15163D20899B65621D65A");
    check_sha1_len(56, "C2DB330F6083854C99D4B5BFB6E8F29F201BE699");
    check_sha1_len(57, "F08F24908D682555111BE7FF6F004E78283D989A");
    check_sha1_len(63, "03F09F5B158A7A8CDAD920BDDC29B81C18A551F5");
    check_sha1_len(64, "0098BA824B5C16427BD7A1122A5A442A25EC644D");
    check_sha1_len(65, "11655326C708D70319BE2610E8A57D9A5B959D3B");
    check_sha1_len(119, "EE971065AAA017E0632A8CA6C77BB3BF8B1DFC56");
    check_sha1_len(120, "F34C1488385346A55709BA056DDD08280DD4C6D6");

    /* Files spanning sha1_calculate's 4096-byte read chunks: 4095, 4096,
     * 4097 and a multi-chunk 10000-byte deterministic pattern
     * (byte i = (i*31+7) % 256). */
    {
        static uint8_t big[10000];
        size_t i;

        for (i = 0; i < sizeof big; i++)
            big[i] = (uint8_t)(i * 31 + 7);
        check_sha1_file(big, 4095, "934544EFC5884E5F54ADE97342528873811D5E83");
        check_sha1_file(big, 4096, "2C177F7CC0E199DAB44868AC2D42A03814E38E75");
        check_sha1_file(big, 4097, "188259446CD63CD102F7C7B3DEAF9DC844E442CE");
        check_sha1_file(big, sizeof big,
           "0A573C2292D5CDF622DEC01189C4B481F84CC8D5");
    }

    /* Missing file is an error, not an empty digest. */
    fd = mkstemp(path);
    assert(fd >= 0);
    assert(close(fd) == 0);
    assert(unlink(path) == 0);
    memset(out, 0xff, sizeof out);
    assert(sha1_calculate(path, out) == -1);
}

static void test_sha1_context_guards(void)
{
#ifndef RHASH_TEST_NO_DIRECT_COPY
    SHA1Context ctx;

    /* NULL context is rejected by every helper, never dereferenced.
     * SHA1Result/SHA1Input(NULL, ...) crashed before their guards. */
    SHA1Reset(NULL);
    SHA1PadMessage(NULL);
    assert(SHA1Result(NULL) == 0);
    SHA1Input(NULL, (const unsigned char *)"abc", 3);
    SHA1Input(NULL, (const unsigned char *)"abc", 0);

    /* Normal flow through the helpers: the "abc" digest words, and a
     * second result call on the computed context leaves them intact. */
    SHA1Reset(&ctx);
    SHA1Input(&ctx, (const unsigned char *)"abc", 3);
    assert(SHA1Result(&ctx) == 1);
    assert(ctx.Computed == 1 && ctx.Corrupted == 0);
    assert(ctx.Message_Digest[0] == 0xA9993E36u);
    assert(ctx.Message_Digest[1] == 0x4706816Au);
    assert(ctx.Message_Digest[4] == 0x9CD0D89Du);
    assert(SHA1Result(&ctx) == 1);
    assert(ctx.Message_Digest[0] == 0xA9993E36u);

    /* Input after the digest is computed corrupts the context, and a
     * corrupted context can no longer produce a result. */
    SHA1Input(&ctx, (const unsigned char *)"x", 1);
    assert(ctx.Corrupted == 1);
    assert(SHA1Result(&ctx) == 0);

    /* A context corrupted with Computed clear likewise rejects input
     * and result.  SHA1Context is public in rhash.h; setting the flag
     * is the only way to reach this state without a >2^64-bit input. */
    SHA1Reset(&ctx);
    ctx.Corrupted = 1;
    SHA1Input(&ctx, (const unsigned char *)"a", 1);
    assert(ctx.Corrupted == 1);
    assert(SHA1Result(&ctx) == 0);

    /* Length_Low (bits) wrapping carries into Length_High.  Presetting
     * the public counters stands in for the 2^32 bits of input that
     * would otherwise be needed to reach the carry. */
    SHA1Reset(&ctx);
    ctx.Length_High = 1;
    ctx.Length_Low = 0xFFFFFFF8u;
    SHA1Input(&ctx, (const unsigned char *)"a", 1);
    assert(ctx.Length_Low == 0);
    assert(ctx.Length_High == 2);
    assert(ctx.Corrupted == 0);

    /* Length_High itself wrapping is the too-long corruption: the
     * byte that wraps is consumed, the rest of the call is not, and
     * no result can be produced. */
    SHA1Reset(&ctx);
    ctx.Length_High = 0xFFFFFFFFu;
    ctx.Length_Low = 0xFFFFFFF8u;
    SHA1Input(&ctx, (const unsigned char *)"ab", 2);
    assert(ctx.Length_Low == 0);
    assert(ctx.Length_High == 0);
    assert(ctx.Corrupted == 1);
    assert(ctx.Message_Block_Index == 1);
    assert(SHA1Result(&ctx) == 0);
#endif
}

static void test_sha1_calculate_errors(void)
{
    char path[] = "/tmp/m64_rhash_test_XXXXXX";
    char out[41];
    int fd;

    /* NULL path or result is an error, not a dereference inside the
     * VFS open or the digest sprintf. */
    assert(sha1_calculate(NULL, out) == -1);

    fd = mkstemp(path);
    assert(fd >= 0);
    assert(write(fd, "abc", 3) == 3);
    assert(close(fd) == 0);

    assert(sha1_calculate(path, NULL) == -1);

    /* A failing first read: error, no digest.  Restoring the default
     * VFS and retrying the same file succeeds with the "abc" digest. */
    install_failing_read_vfs();
    fail_at_read = 1;
    read_count = 0;
    memset(out, 0xff, sizeof out);
    assert(sha1_calculate(path, out) == -1);
    fail_at_read = 0;
    restore_default_vfs();
    assert(sha1_calculate(path, out) == 0);
    assert(strcmp(out, "A9993E364706816ABA3E25717850C26C9CD0D89D") == 0);
    assert(unlink(path) == 0);

    /* A failing second read of a multi-chunk file is an error, not a
     * digest of the prefix already consumed. */
    {
        /* Fresh template: the first mkstemp overwrote the XXXXXX in
         * path, and unlink does not restore it (glibc then fails). */
        char path2[] = "/tmp/m64_rhash_test_XXXXXX";
        static uint8_t big[4097];
        size_t i;

        for (i = 0; i < sizeof big; i++)
            big[i] = (uint8_t)(i * 31 + 7);
        fd = mkstemp(path2);
        assert(fd >= 0);
        assert(write(fd, big, sizeof big) == (ssize_t)sizeof big);
        assert(close(fd) == 0);

        install_failing_read_vfs();
        fail_at_read = 2;
        read_count = 0;
        memset(out, 0xff, sizeof out);
        assert(sha1_calculate(path2, out) == -1);
        fail_at_read = 0;
        restore_default_vfs();
        assert(sha1_calculate(path2, out) == 0);
        assert(strcmp(out, "188259446CD63CD102F7C7B3DEAF9DC844E442CE") == 0);
        assert(unlink(path2) == 0);
    }
}

static void test_djb2(void)
{
    assert(djb2_calculate("") == 5381u);
    assert(djb2_calculate("a") == 177670u);
    assert(djb2_calculate("abc") == 193485963u);
    assert(djb2_calculate("hello") == 261238937u);
    /* Case and embedded content matter; a trailing byte changes the hash. */
    assert(djb2_calculate("abd") != djb2_calculate("abc"));
    assert(djb2_calculate("ABC") != djb2_calculate("abc"));
}

int main(void)
{
#if !defined(MSB_FIRST) && !defined(__x86_64) && !defined(__i386) && !defined(_M_IX86) && !defined(_M_X64)
    check_endian_helpers();
#endif
    test_sha256();
    test_crc32();
    test_sha1();
    test_sha1_context_guards();
    test_sha1_calculate_errors();
    test_djb2();
    return 0;
}
