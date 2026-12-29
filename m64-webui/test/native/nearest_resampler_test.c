#include <stdlib.h>
#include <audio/audio_resampler.h>
#include <assert.h>
#include <string.h>

static int denied;
void *test_calloc(size_t count, size_t size)
{
    return denied ? NULL : calloc(count, size);
}

int main(void)
{
    const audio_frame_float_t input[] = {{0, 0}, {1, -1}, {.5f, -.5f}, {.25f, -.25f}};
    audio_frame_float_t output[5] = {0};
    struct resampler_data data = {.data_in = &input[0].l, .data_out = &output[0].l,
                                  .input_frames = 2, .ratio = 2};
    void *state = nearest_resampler.init(NULL, 1, RESAMPLER_QUALITY_NORMAL, 0);
    assert(state);
    nearest_resampler.process(state, &data);
    assert(data.output_frames == 0);
    data.data_in = &input[2].l;
    nearest_resampler.process(state, &data);
    const audio_frame_float_t expected[] = {input[2], input[2], input[3], input[3], {0, 0}};
    assert(data.output_frames == 4 && !memcmp(output, expected, sizeof output));
    nearest_resampler.free(state);

    denied = 1;
    state = nearest_resampler.init(NULL, 1, RESAMPLER_QUALITY_NORMAL, 0);
    assert(!state);
    nearest_resampler.free(state);
    return 0;
}
