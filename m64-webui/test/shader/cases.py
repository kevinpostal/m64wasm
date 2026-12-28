"""Expected binary readbacks, before probe words, in fixture emission order."""

from struct import pack


# OpenGL rows are returned bottom first. Both position and UV must pass through
# exactly; checking the four fragment samples alone cannot establish that.
GLES = bytes.fromhex('ff0000ff 00ff0080 0000ff40 0c22384e') + pack(
    '<18f', -1, -1, 0, 1,  3, -1, 0, 1,  -1, 3, 0, 1,  0, 0,  2, 0,  0, 2)

# Five four-word pages are selected by the UBO. Page 2 is never addressed.
CANARY = 0xa5a5a5a5
MASK = pack('<24I', *([0] * 8 + [CANARY] * 4 + [0] * 12))
RESOLVE = pack('<24I',
    CANARY, 0x12345601, 0xa5a55602, 0x12a556a5,
    CANARY, 0x12345605, 0xa5a55606, 0x12a556a5,
    CANARY, CANARY, CANARY, CANARY,
    CANARY, 0x1234560d, 0xa5a5560e, 0x12a556a5,
    CANARY, 0x12345611, 0xa5a55612, 0x12a556a5,
    CANARY, 0x12345615, 0xa5a55616, 0x12a556a5)

# Only a 4x2 rectangle in the 16x8 workgroup is inside the VI resolution.
# Each texel is RGBA8_UINT; alpha is a 3-bit coverage value, not opacity.
def scanout(top, bottom):
    padding = b'\xa5' * (12 * 4)
    return bytes.fromhex(top) + padding + bytes.fromhex(bottom) + padding + b'\xa5' * (6 * 16 * 4)


EXTRACT = {
    # 32-bit framebuffer wraps after four pixels. Ignore the low five alpha bits.
    '8888': scanout('ff800003 00abff06 12345600 789abc01', 'ff800003 00abff06 12345600 789abc01'),
    # Two hidden bits combine with the low pixel bit after the halfword swap.
    '5551': scanout('f8f80001 00f8f804 f8000004 00f80001', '0000f806 f8f8f803 00000007 f800f802'),
    'blank': scanout('00000000 ' * 4, '00000000 ' * 4),
    # At 2x the first row alternates slices 3/2, the next 1/0. AA is disabled.
    'scaled': scanout('33020007 22030007 33030007 22000007', '11020007 00abff07 11030007 12345607'),
}

# RDRAM bytes 10..2f. Four color pixels straddle the wrap; only the
# halfword case also updates a disjoint depth surface (bytes 1c..23).
# Each vector is (new reference, one 2x sample, that sample's hidden bits).
UPSCALE = {
    8: (
        '1011a5a5 14151617 a5a5a5a5 1c1da5a5 a5a5a5a5 a5a5a5a5 a5a5a5a5 a5a52e2f',
        '10a5a5a5 a5a5a5a5 a5a5a5a5 a5a5a5a5 a5a5a5a5 a5a5a5a5 a5a5a5a5 a5a52e2f',
        'a5a5a5a5 a5a5a5a5 a5a5a5a5 a5a5a503',
    ),
    16: (
        '10111213 14151617 a5a5a5a5 1c1d1e1f 20212223 a5a5a5a5 a5a5a5a5 2c2d2e2f',
        '10111213 a5a5a5a5 a5a5a5a5 a5a51e1f 20212223 a5a5a5a5 a5a5a5a5 2c2d2e2f',
        '0001a5a5 a5a5a500 0102a5a5 a5a50003',
    ),
    32: (
        '10111213 14151617 a5a5a5a5 1c1da5a5 a5a5a5a5 a5a5a5a5 28292a2b 2c2d2e2f',
        '10111213 a5a5a5a5 a5a5a5a5 a5a5a5a5 a5a5a5a5 a5a5a5a5 28292a2b 2c2d2e2f',
        '0001a5a5 a5a5a5a5 a5a5a5a5 02010003',
    ),
}

RDP = 'm64-webui/code/src/mupen64plus-video-paraLLEl/parallel-rdp/parallel-rdp/shaders/'
# Full-coverage triples keep the center, even if it is an outlier. Otherwise
# the RGB channels use the median independently, retaining the center coverage.
DIVOT = bytes.fromhex('1e0a3207 1e144607 023c0802 03320707')
FETCH_BUG = bytes.fromhex('0c501204 0d461107 0a141e07 28323c07')
DIVOT_STAGES = (RDP + 'fullscreen.vert', RDP + 'vi_divot.frag')

# Upper row: discard the two undercovered neighbors. Per-channel sums of
# second extrema are (216,170,161) and (136,172,192); the missing fractions
# are 4/8 and 2/8. Repeating the horizontal pair in place of the lower two
# changes those sums to (320,140,128) and (72,204,264).
FETCH_STAGES = (RDP + 'fullscreen.vert', RDP + 'vi_fetch.frag')
AA = bytes((108,85,81,3, 54,73,88,5))
AA_BUG = bytes((160,70,64,3, 38,81,106,5))
# Lower row: straight copy or dither around (72,88,104) and (56,72,96).
# Net votes: (0,-2,+2), (+3,+1,+3); with bug: (-1,-3,+1), (+3,-1,+1).
COPY = bytes((74,93,110,7, 56,78,98,7))
DITHER = bytes((72,86,106,7, 59,73,99,7))
DITHER_BUG = bytes((71,85,105,7, 59,71,97,7))

CASES = {
    'gles300': {
        'texture': (GLES, ('m64-webui/code/shader_vert.hlsl', 'm64-webui/code/shader_frag.hlsl')),
    },
    'vulkan-clear': {
        'indirect': (pack('<4I', 0, 1, 1, 0) * 20, (RDP + 'clear_indirect_buffer.comp',)),
        'mask': (MASK, (RDP + 'clear_write_mask.comp',)),
        'resolve': (RESOLVE, (RDP + 'masked_rdram_resolve.comp',)),
    },
    'vulkan-upscale': {
        f'upscale-{phase}-{width}': (
            bytes.fromhex(ref) + (bytes.fromhex(color) * 4 + bytes.fromhex(hidden) * 4 if phase == 'pre' else b''),
            (RDP + f'update_upscaled_domain_{phase}.comp',),
        )
        for phase in ('pre', 'post') for width, (ref, color, hidden) in UPSCALE.items()
    },
    'vulkan-vi-fetch-bug': {
        'divot-fetch': (DIVOT + FETCH_BUG, DIVOT_STAGES),
        'fetch-bug': (AA + COPY + AA_BUG + COPY, FETCH_STAGES),
        'fetch-bug-dither': (AA + DITHER + AA_BUG + DITHER_BUG, FETCH_STAGES),
    },
    'vulkan-vi': {
        'divot': (DIVOT, DIVOT_STAGES),
        'fetch': (AA + COPY, FETCH_STAGES),
        'fetch-dither': (AA + DITHER, FETCH_STAGES),
        **{f'extract-{mode}': (pixels, (RDP + 'extract_vram.comp',)) for mode, pixels in EXTRACT.items()},
        # Premultiply the RGB primaries by 1, 128/255 and 64/255; no residual alpha.
        'blend': (bytes.fromhex('ff000000 00800000 00004000 00000000'),
                  (RDP + 'fullscreen.vert', RDP + 'vi_blend_fields.frag')),
        # Half-height UV offset with clamp to edge repeats the last row.
        'deinterlace': (bytes.fromhex('0000ff40 ffffff00') * 2,
                        (RDP + 'vi_deinterlace.vert', RDP + 'vi_deinterlace.frag')),
    },
}
