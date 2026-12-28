cmake_minimum_required(VERSION 3.20)
project(m64_native_units LANGUAGES C)

option(SANITIZE "Run ASan and UBSan instead of collecting coverage" OFF)
if(NOT SANITIZE AND (NOT CMAKE_C_COMPILER_ID STREQUAL "Clang" OR NOT CMAKE_C_COMPILER_VERSION MATCHES "^18\\."))
    message(FATAL_ERROR "Native coverage needs Clang 18 and matching LLVM tools")
endif()
set(CMAKE_EXPORT_COMPILE_COMMANDS ON)
get_filename_component(repo "${CMAKE_CURRENT_SOURCE_DIR}/../../.." ABSOLUTE)
set(src "${repo}/m64-webui/code/src")
set(si "${src}/mupen64plus-core/src/si")
set(api "${src}/mupen64plus-core/src/api")

add_compile_options(-O0 -g -UNDEBUG)
if(SANITIZE)
    add_compile_options(-fsanitize=address,undefined -fno-sanitize-recover=all)
    add_link_options(-fsanitize=address,undefined)
endif()

enable_testing()
function(native_unit component)
    add_library(${component} OBJECT ${ARGN})
    target_include_directories(${component} PUBLIC "${si}" "${si}/.." "${src}/Graphics"
                               "${src}/libretro-common/include")
    add_executable(${component}_test "${component}_test.c")
    target_link_libraries(${component}_test PRIVATE ${component} m)
    if(NOT SANITIZE)
        target_compile_options(${component} PRIVATE -fprofile-instr-generate -fcoverage-mapping
                               "-fcoverage-prefix-map=${repo}=/source")
        target_link_options(${component}_test PRIVATE -fprofile-instr-generate)
    endif()
    if(component STREQUAL "interpreter")
        foreach(mode pure-interpreter cached-interpreter)
            add_test(NAME ${mode} COMMAND interpreter_test ${mode})
            set_tests_properties(${mode} PROPERTIES TIMEOUT 15)
        endforeach()
    else()
        add_test(NAME ${component} COMMAND ${component}_test)
    endif()
endfunction()

native_unit(3dmaths "${src}/Graphics/3dmaths.c")
target_compile_options(3dmaths PRIVATE -include "${CMAKE_CURRENT_SOURCE_DIR}/math_bindings.h")
native_unit(callbacks "${api}/callbacks.c")
native_unit(config "${api}/config.c")
target_sources(config_test PRIVATE "${api}/callbacks.c")
target_compile_options(config PRIVATE -include "${CMAKE_CURRENT_SOURCE_DIR}/config_alloc.h")
option(HAVE_OPENGLES "Exercise GLES option translation" OFF)
option(HAVE_THR_AL "Exercise threaded Angrylion option translation" OFF)
foreach(feature HAVE_OPENGLES HAVE_THR_AL)
    if(${feature})
        target_compile_definitions(config PUBLIC ${feature})
    endif()
endforeach()
native_unit(frontend "${api}/frontend.c")
native_unit(netplay "${src}/libretro/netplay.c")
target_include_directories(netplay PUBLIC "${src}/libretro")
target_compile_options(netplay PRIVATE -include "${CMAKE_CURRENT_SOURCE_DIR}/netplay_io.h")
foreach(unit plugin emulate_game_controller_via_input_plugin rumble_via_input_plugin)
    native_unit(${unit} "${src}/mupen64plus-core/src/plugin/${unit}.c")
    target_include_directories(${unit} PUBLIC "${src}/libretro")
endforeach()
target_compile_definitions(plugin PRIVATE HAVE_OPENGL HAVE_THR_AL HAVE_RICE HAVE_GLN64
                           HAVE_GLIDE64 HAVE_PARALLEL HAVE_PARALLEL_RSP)
set(cpu "${src}/mupen64plus-core/src/r4300")
native_unit(mi_controller "${cpu}/mi_controller.c")
native_unit(interpreter
    "${cpu}/r4300.c" "${cpu}/r4300_core.c" "${cpu}/recomp.c" "${cpu}/empty_dynarec.c"
    "${cpu}/pure_interp.c" "${cpu}/cached_interp.c" "${cpu}/exception.c"
    "${cpu}/tlb.c" "${cpu}/cp0.c" "${cpu}/cp1.c")
target_sources(interpreter_test PRIVATE "${api}/callbacks.c" "${cpu}/mi_controller.c"
               "${src}/libretro-common/encodings/encoding_crc32.c")
target_include_directories(interpreter PUBLIC "${src}/libretro" "${api}")
target_compile_definitions(interpreter PUBLIC NO_ASM NO_LIBCO NOSSE)
option(TEST_SSE2 "Run the SSE2 implementations of the audio converters" OFF)
foreach(converter float_to_s16 s16_to_float)
    native_unit(${converter} "${src}/libretro-common/audio/conversion/${converter}.c")
    # Measure the portable implementation on both ARM and x86. SIMD
    # implementations have their own source and execution obligations.
    target_compile_definitions(${converter} PUBLIC DONT_WANT_ARM_OPTIMIZATIONS)
    if(TEST_SSE2)
        target_compile_options(${converter} PRIVATE -msse2)
        target_compile_definitions(${converter}_test PRIVATE TEST_SSE2)
    elseif(CMAKE_SYSTEM_PROCESSOR MATCHES "^(x86_64|AMD64|i.86)$")
        target_compile_options(${converter} PRIVATE -mno-sse2)
    endif()
endforeach()
native_unit(cxd4 "${src}/mupen64plus-rsp-cxd4/rsp.c")
target_include_directories(cxd4 PUBLIC "${src}/mupen64plus-rsp-cxd4" "${api}")
target_compile_definitions(cxd4 PUBLIC NOSSE __LIBRETRO__ M64P_PLUGIN_API M64P_CORE_PROTOTYPES)
target_sources(cxd4_test PRIVATE cxd4_divide.c cxd4_module.c cxd4_multiply.c
                                 cxd4_scalar.c cxd4_select.c)
set_tests_properties(cxd4 PROPERTIES TIMEOUT 15)
native_unit(encoding_crc32 "${src}/libretro-common/encodings/encoding_crc32.c")
native_unit(encoding_utf "${src}/libretro-common/encodings/encoding_utf.c")
target_compile_definitions(encoding_utf PRIVATE malloc=test_malloc calloc=test_calloc strdup=test_strdup)
target_sources(encoding_utf_test PRIVATE "${src}/libretro-common/compat/compat_strl.c")
native_unit(string_list "${src}/libretro-common/lists/string_list.c")
target_compile_definitions(string_list PRIVATE malloc=test_malloc calloc=test_calloc
                           realloc=test_realloc strdup=test_strdup)
target_sources(string_list_test PRIVATE "${src}/libretro-common/compat/compat_strl.c")
native_unit(memalign "${src}/libretro-common/memmap/memalign.c")
target_compile_definitions(memalign PRIVATE malloc=test_malloc free=test_free)
foreach(unit compat_fnmatch compat_getopt compat_strcasestr compat_strl)
    native_unit(${unit} "${src}/libretro-common/compat/${unit}.c")
endforeach()
target_compile_definitions(compat_strl PRIVATE malloc=test_malloc)
native_unit(libretro_crc "${src}/libretro/libretro_crc.c")
native_unit(get_time_using_C_localtime
    "${src}/mupen64plus-core/src/plugin/get_time_using_C_localtime.c")
target_compile_definitions(get_time_using_C_localtime PRIVATE time=test_time)
set(resamplers "${src}/libretro-common/audio/resampler")
native_unit(audio_resampler "${resamplers}/audio_resampler.c")
target_compile_options(audio_resampler PRIVATE -include "${CMAKE_CURRENT_SOURCE_DIR}/string_bindings.h")
target_compile_definitions(audio_resampler_test PRIVATE DONT_WANT_ARM_OPTIMIZATIONS)
target_sources(audio_resampler_test PRIVATE
    "${resamplers}/drivers/nearest_resampler.c" "${resamplers}/drivers/null_resampler.c"
    "${resamplers}/drivers/sinc_resampler.c" "${src}/libretro-common/memmap/memalign.c"
    "${src}/libretro-common/compat/compat_strl.c")
native_unit(null_resampler "${resamplers}/drivers/null_resampler.c")
native_unit(nearest_resampler "${src}/libretro-common/audio/resampler/drivers/nearest_resampler.c")
target_compile_definitions(nearest_resampler PRIVATE calloc=test_calloc)
native_unit(af_rtc "${si}/af_rtc.c")
foreach(unit cart_rom sram)
    native_unit(${unit} "${si}/../pi/${unit}.c")
endforeach()
foreach(unit rdram rdram_detection_hack ri_controller)
    native_unit(${unit} "${si}/../ri/${unit}.c")
endforeach()
target_sources(ri_controller_test PRIVATE "${si}/../ri/rdram.c")
foreach(unit sram rdram rdram_detection_hack ri_controller)
    target_include_directories(${unit} PUBLIC "${src}/libretro")
endforeach()
native_unit(eeprom "${si}/eeprom.c")
native_unit(mempak "${si}/mempak.c")
native_unit(rumblepak "${si}/rumblepak.c")
native_unit(transferpak "${si}/transferpak.c")
target_sources(transferpak_test PRIVATE "${si}/../gb/gb_cart.c" "${api}/callbacks.c")
native_unit(game_controller "${si}/game_controller.c")
target_sources(game_controller_test PRIVATE "${si}/mempak.c" "${si}/rumblepak.c" "${si}/transferpak.c"
               "${si}/../gb/gb_cart.c" "${api}/callbacks.c")
native_unit(config_file "${src}/libretro-common/file/config_file.c")
target_compile_options(config_file PRIVATE -include "${CMAKE_CURRENT_SOURCE_DIR}/fault_alloc.h")
target_sources(config_file_test PRIVATE
    "${src}/libretro-common/file/file_path.c"
    "${src}/libretro-common/streams/file_stream.c"
    "${src}/libretro-common/vfs/vfs_implementation.c"
    "${src}/libretro-common/lists/string_list.c"
    "${src}/libretro-common/compat/compat_strl.c"
    "${src}/libretro-common/compat/compat_strcasestr.c")
native_unit(file_path "${src}/libretro-common/file/file_path.c")
target_sources(file_path_test PRIVATE
    "${src}/libretro-common/compat/compat_strl.c"
    "${src}/libretro-common/compat/compat_strcasestr.c")
native_unit(rhash "${src}/libretro-common/hash/rhash.c")
target_compile_options(rhash PRIVATE -include "${CMAKE_CURRENT_SOURCE_DIR}/endian_bindings.h")
target_sources(rhash_test PRIVATE
    "${src}/libretro-common/streams/file_stream.c"
    "${src}/libretro-common/vfs/vfs_implementation.c")
native_unit(file_stream "${src}/libretro-common/streams/file_stream.c")
target_compile_definitions(file_stream PRIVATE malloc=test_malloc realloc=test_realloc free=test_free)
target_sources(file_stream_test PRIVATE
    "${src}/libretro-common/vfs/vfs_implementation.c"
    "${src}/libretro-common/hash/rhash.c")
set_source_files_properties("${src}/libretro-common/vfs/vfs_implementation.c"
    PROPERTIES COMPILE_DEFINITIONS VFS_FRONTEND)
native_unit(features_cpu "${src}/libretro-common/features/features_cpu.c")
target_compile_options(features_cpu PRIVATE -include "${CMAKE_CURRENT_SOURCE_DIR}/timer_bindings.h")
target_sources(features_cpu_test PRIVATE "${src}/libretro-common/compat/compat_strl.c")
native_unit(sinc_resampler "${resamplers}/drivers/sinc_resampler.c")
target_compile_definitions(sinc_resampler PRIVATE DONT_WANT_ARM_OPTIMIZATIONS calloc=test_calloc)
target_compile_definitions(sinc_resampler_test PRIVATE malloc=test_malloc)
target_sources(sinc_resampler_test PRIVATE "${src}/libretro-common/memmap/memalign.c")
target_compile_options(sinc_resampler PRIVATE
    -include "${CMAKE_CURRENT_SOURCE_DIR}/filter_bindings.h")
if(NOT TEST_SSE2 AND CMAKE_SYSTEM_PROCESSOR MATCHES "^(x86_64|AMD64|i.86)$")
    target_compile_options(sinc_resampler PRIVATE -U__SSE__ -U__AVX__)
endif()
native_unit(vfs_implementation "${src}/libretro-common/vfs/vfs_implementation.c")
native_unit(stdstring "${src}/libretro-common/string/stdstring.c")
target_sources(stdstring_test PRIVATE "${src}/libretro-common/encodings/encoding_utf.c"
    "${src}/libretro-common/compat/compat_strl.c")
native_unit(config_file_userdata "${src}/libretro-common/file/config_file_userdata.c")
target_sources(config_file_userdata_test PRIVATE
    "${src}/libretro-common/file/config_file.c"
    "${src}/libretro-common/file/file_path.c"
    "${src}/libretro-common/streams/file_stream.c"
    "${src}/libretro-common/vfs/vfs_implementation.c"
    "${src}/libretro-common/lists/string_list.c"
    "${src}/libretro-common/compat/compat_strl.c"
    "${src}/libretro-common/compat/compat_strcasestr.c")
set(hle "${src}/mupen64plus-rsp-hle/src")
native_unit(hle_memory "${hle}/hle_memory.c")
target_compile_options(hle_memory PRIVATE -include "${CMAKE_CURRENT_SOURCE_DIR}/hle_bindings.h")
target_include_directories(hle_memory PUBLIC "${hle}")
native_unit(jpeg "${hle}/jpeg.c")
target_compile_options(jpeg PRIVATE -include "${CMAKE_CURRENT_SOURCE_DIR}/hle_bindings.h")
target_include_directories(jpeg PUBLIC "${hle}")
target_sources(jpeg_test PRIVATE "${hle}/hle_memory.c")
