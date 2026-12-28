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

RDP = 'm64-webui/code/src/mupen64plus-video-paraLLEl/parallel-rdp/parallel-rdp/shaders/'
CASES = {
    'gles300': {
        'texture': (GLES, ('m64-webui/code/shader_vert.hlsl', 'm64-webui/code/shader_frag.hlsl')),
    },
    'vulkan-clear': {
        'indirect': (pack('<4I', 0, 1, 1, 0) * 20, (RDP + 'clear_indirect_buffer.comp',)),
        'mask': (MASK, (RDP + 'clear_write_mask.comp',)),
        'resolve': (RESOLVE, (RDP + 'masked_rdram_resolve.comp',)),
    },
    'vulkan-vi': {
        # Premultiply the RGB primaries by 1, 128/255 and 64/255; no residual alpha.
        'blend': (bytes.fromhex('ff000000 00800000 00004000 00000000'),
                  (RDP + 'fullscreen.vert', RDP + 'vi_blend_fields.frag')),
        # Half-height UV offset with clamp to edge repeats the last row.
        'deinterlace': (bytes.fromhex('0000ff40 ffffff00') * 2,
                        (RDP + 'vi_deinterlace.vert', RDP + 'vi_deinterlace.frag')),
    },
}
