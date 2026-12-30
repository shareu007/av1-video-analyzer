cmake_minimum_required(VERSION 3.20)
project(ova_native_adapters VERSION 0.1.0 LANGUAGES C CXX)

set(
  OVA_INSPECTION_ADAPTER_LIBRARY ""
  CACHE FILEPATH "Fixed-build libaom inspection adapter library"
)
set(
  OVA_LIBAOM_PATCH_LIBRARY ""
  CACHE FILEPATH "Pinned instrumented libaom patch library implementing ova_libaom_patch v1"
)
set(
  OVA_LIBAOM_BUILD_ID ""
  CACHE STRING "Stable <=40-byte ID for the pinned instrumented libaom build manifest"
)
set(
  OVA_LIBAOM_SOURCE_DIR ""
  CACHE PATH "Pinned libaom source tree used by the built-in inspection producer"
)
set(
  OVA_LIBAOM_BUILD_DIR ""
  CACHE PATH "Pinned libaom build tree containing config/aom_config.h"
)
set(
  OVA_LIBAOM_LIBRARY ""
  CACHE FILEPATH "Pinned CONFIG_INSPECTION=1 libaom library"
)
set(
  OVA_FFMPEG_INCLUDE_DIR ""
  CACHE PATH "FFmpeg include directory for ova_ff_block_inspector"
)
set(
  OVA_FFMPEG_LIB_DIR ""
  CACHE PATH "FFmpeg lib directory containing avformat/avcodec/avutil import libs"
)
set(
  OVA_LIBDE265_SOURCE_DIR ""
  CACHE PATH "libde265 source tree for ova_hevc_inspector"
)
set(
  OVA_LIBDE265_BUILD_DIR ""
  CACHE PATH "libde265 build tree containing libde265/de265-version.h"
)
set(
  OVA_LIBDE265_LIBRARY ""
  CACHE FILEPATH "Static libde265 library for ova_hevc_inspector"
)
set(
  OVA_LIBVPX_SOURCE_DIR ""
  CACHE PATH "libvpx source tree for ova_vp9_inspector"
)

option(OVA_BUILD_FFMPEG_DEMUX "Build FFmpeg demux adapter and worker" ON)

include(GNUInstallDirs)
if(OVA_BUILD_FFMPEG_DEMUX)
find_package(PkgConfig REQUIRED)
pkg_check_modules(FFMPEG REQUIRED IMPORTED_TARGET libavformat libavcodec libavutil)

add_library(ova_ffmpeg_demux SHARED ffmpeg_demux_adapter.c)
target_compile_features(ova_ffmpeg_demux PRIVATE c_std_11)
target_compile_definitions(ova_ffmpeg_demux PRIVATE OVA_ADAPTER_BUILD=1)
target_include_directories(
  ova_ffmpeg_demux
  PUBLIC
    $<BUILD_INTERFACE:${CMAKE_CURRENT_SOURCE_DIR}/include>
    $<INSTALL_INTERFACE:${CMAKE_INSTALL_INCLUDEDIR}>
)
target_link_libraries(ova_ffmpeg_demux PRIVATE PkgConfig::FFMPEG)
if(UNIX AND NOT APPLE AND CMAKE_C_COMPILER_ID MATCHES "GNU|Clang")
  target_link_options(ova_ffmpeg_demux PRIVATE "-Wl,--build-id=none")
endif()
set_target_properties(
  ova_ffmpeg_demux
  PROPERTIES
    C_VISIBILITY_PRESET hidden
    VISIBILITY_INLINES_HIDDEN YES
)
if(APPLE)
  set_target_properties(ova_ffmpeg_demux PROPERTIES INSTALL_RPATH "@loader_path")
elseif(UNIX)
  set_target_properties(ova_ffmpeg_demux PROPERTIES INSTALL_RPATH "$ORIGIN")
endif()

if(CMAKE_C_COMPILER_ID MATCHES "GNU|Clang")
  target_compile_options(
    ova_ffmpeg_demux
    PRIVATE -pedantic -Wall -Wextra -Werror
  )
elseif(MSVC)
  target_compile_options(ova_ffmpeg_demux PRIVATE /W4 /WX)
endif()

add_executable(ova_ffmpeg_demux_smoke test/ffmpeg-demux-smoke.c)
target_compile_features(ova_ffmpeg_demux_smoke PRIVATE c_std_11)
target_include_directories(ova_ffmpeg_demux_smoke PRIVATE include)
target_link_libraries(ova_ffmpeg_demux_smoke PRIVATE ova_ffmpeg_demux)

add_executable(
  ova_ffmpeg_demux_worker
  ffmpeg_demux_worker.c
  worker_limits.c
  worker_sandbox.c
)
target_compile_features(ova_ffmpeg_demux_worker PRIVATE c_std_11)
target_include_directories(ova_ffmpeg_demux_worker PRIVATE include)
target_link_libraries(ova_ffmpeg_demux_worker PRIVATE ova_ffmpeg_demux)
if(UNIX AND NOT APPLE AND CMAKE_C_COMPILER_ID MATCHES "GNU|Clang")
  target_link_options(ova_ffmpeg_demux_worker PRIVATE "-Wl,--build-id=none")
endif()
if(APPLE)
  set_target_properties(
    ova_ffmpeg_demux_worker
    PROPERTIES INSTALL_RPATH "@loader_path/../${CMAKE_INSTALL_LIBDIR}"
  )
elseif(UNIX)
  set_target_properties(
    ova_ffmpeg_demux_worker
    PROPERTIES INSTALL_RPATH "$ORIGIN/../${CMAKE_INSTALL_LIBDIR}"
  )
endif()

if(CMAKE_C_COMPILER_ID MATCHES "GNU|Clang")
  target_compile_options(
    ova_ffmpeg_demux_worker
    PRIVATE -pedantic -Wall -Wextra -Werror
  )
elseif(MSVC)
  target_compile_options(ova_ffmpeg_demux_worker PRIVATE /W4 /WX)
endif()
endif()

set(OVA_LIBAOM_BUILTIN_VALUES
  "${OVA_LIBAOM_SOURCE_DIR}"
  "${OVA_LIBAOM_BUILD_DIR}"
  "${OVA_LIBAOM_LIBRARY}"
)
set(OVA_LIBAOM_BUILTIN_VALUE_COUNT 0)
foreach(OVA_LIBAOM_BUILTIN_VALUE IN LISTS OVA_LIBAOM_BUILTIN_VALUES)
  if(OVA_LIBAOM_BUILTIN_VALUE)
    math(EXPR OVA_LIBAOM_BUILTIN_VALUE_COUNT "${OVA_LIBAOM_BUILTIN_VALUE_COUNT} + 1")
  endif()
endforeach()
if(OVA_LIBAOM_BUILTIN_VALUE_COUNT GREATER 0
    AND NOT OVA_LIBAOM_BUILTIN_VALUE_COUNT EQUAL 3)
  message(FATAL_ERROR
    "OVA_LIBAOM_SOURCE_DIR, OVA_LIBAOM_BUILD_DIR and OVA_LIBAOM_LIBRARY are an atomic configuration"
  )
endif()
if(OVA_INSPECTION_ADAPTER_LIBRARY
    AND (OVA_LIBAOM_PATCH_LIBRARY OR OVA_LIBAOM_BUILTIN_VALUE_COUNT EQUAL 3))
  message(FATAL_ERROR "Select either a prebuilt inspection adapter or one libaom producer")
endif()
if(OVA_LIBAOM_PATCH_LIBRARY AND OVA_LIBAOM_BUILTIN_VALUE_COUNT EQUAL 3)
  message(FATAL_ERROR "Select either a prebuilt patch library or the built-in libaom producer")
endif()

set(OVA_EFFECTIVE_LIBAOM_PATCH "${OVA_LIBAOM_PATCH_LIBRARY}")
if(OVA_LIBAOM_BUILTIN_VALUE_COUNT EQUAL 3)
  foreach(OVA_REQUIRED_LIBAOM_PATH
      "${OVA_LIBAOM_SOURCE_DIR}/aom/aom_decoder.h"
      "${OVA_LIBAOM_SOURCE_DIR}/av1/decoder/inspection.h"
      "${OVA_LIBAOM_BUILD_DIR}/config/aom_config.h"
      "${OVA_LIBAOM_LIBRARY}")
    if(NOT EXISTS "${OVA_REQUIRED_LIBAOM_PATH}")
      message(FATAL_ERROR "Missing pinned libaom build input: ${OVA_REQUIRED_LIBAOM_PATH}")
    endif()
  endforeach()
  add_library(ova_libaom_builtin_patch STATIC libaom_builtin_inspection_patch.c)
  target_compile_features(ova_libaom_builtin_patch PRIVATE c_std_11)
  target_include_directories(
    ova_libaom_builtin_patch
    PRIVATE
      include
      "${OVA_LIBAOM_SOURCE_DIR}"
      "${OVA_LIBAOM_BUILD_DIR}"
  )
  target_link_libraries(ova_libaom_builtin_patch PRIVATE "${OVA_LIBAOM_LIBRARY}")
  set_target_properties(ova_libaom_builtin_patch PROPERTIES POSITION_INDEPENDENT_CODE ON)
  if(CMAKE_C_COMPILER_ID MATCHES "GNU|Clang")
    target_compile_options(
      ova_libaom_builtin_patch PRIVATE -pedantic -Wall -Wextra -Werror
    )
  elseif(MSVC)
    target_compile_options(ova_libaom_builtin_patch PRIVATE /W3)
  endif()
  set(OVA_EFFECTIVE_LIBAOM_PATCH ova_libaom_builtin_patch)
endif()

set(OVA_EFFECTIVE_INSPECTION_ADAPTER "${OVA_INSPECTION_ADAPTER_LIBRARY}")
if(OVA_EFFECTIVE_LIBAOM_PATCH)
  if(NOT OVA_LIBAOM_BUILD_ID)
    message(FATAL_ERROR "OVA_LIBAOM_BUILD_ID is required with a libaom producer")
  endif()
  add_library(ova_libaom_inspection SHARED libaom_inspection_adapter.c)
  target_compile_features(ova_libaom_inspection PRIVATE c_std_11)
  target_compile_definitions(
    ova_libaom_inspection
    PRIVATE
      OVA_ADAPTER_BUILD=1
      OVA_LIBAOM_BUILD_ID="${OVA_LIBAOM_BUILD_ID}"
  )
  target_include_directories(
    ova_libaom_inspection
    PUBLIC
      $<BUILD_INTERFACE:${CMAKE_CURRENT_SOURCE_DIR}/include>
      $<INSTALL_INTERFACE:${CMAKE_INSTALL_INCLUDEDIR}>
  )
  target_link_libraries(ova_libaom_inspection PRIVATE ${OVA_EFFECTIVE_LIBAOM_PATCH})
  set_target_properties(
    ova_libaom_inspection
    PROPERTIES C_VISIBILITY_PRESET hidden VISIBILITY_INLINES_HIDDEN YES
  )
  if(CMAKE_C_COMPILER_ID MATCHES "GNU|Clang")
    target_compile_options(ova_libaom_inspection PRIVATE -pedantic -Wall -Wextra -Werror)
  elseif(MSVC)
    target_compile_options(ova_libaom_inspection PRIVATE /W3)
  endif()
  set(OVA_EFFECTIVE_INSPECTION_ADAPTER ova_libaom_inspection)
  install(
    TARGETS ova_libaom_inspection
    LIBRARY DESTINATION ${CMAKE_INSTALL_LIBDIR}
    RUNTIME DESTINATION ${CMAKE_INSTALL_BINDIR}
  )
endif()

add_executable(
  ova_libaom_builtin_inspection_smoke
  libaom_builtin_inspection_patch.c
  test/libaom-fixture/libaom-fixture.c
  test/libaom-builtin-inspection-smoke.c
)
target_compile_features(ova_libaom_builtin_inspection_smoke PRIVATE c_std_11)
target_include_directories(
  ova_libaom_builtin_inspection_smoke
  PRIVATE test/libaom-fixture include
)
if(CMAKE_C_COMPILER_ID MATCHES "GNU|Clang")
  target_compile_options(
    ova_libaom_builtin_inspection_smoke
    PRIVATE -UNDEBUG -pedantic -Wall -Wextra -Werror
  )
elseif(MSVC)
  target_compile_options(ova_libaom_builtin_inspection_smoke PRIVATE /UNDEBUG /W3)
endif()

if(OVA_EFFECTIVE_INSPECTION_ADAPTER)
  add_executable(
    ova_inspection_worker
    inspection_worker.c
    worker_limits.c
    worker_sandbox.c
  )
  target_compile_features(ova_inspection_worker PRIVATE c_std_11)
  target_include_directories(ova_inspection_worker PRIVATE include)
  target_link_libraries(
    ova_inspection_worker
    PRIVATE ${OVA_EFFECTIVE_INSPECTION_ADAPTER}
  )
  if(CMAKE_C_COMPILER_ID MATCHES "GNU|Clang")
    target_compile_options(
      ova_inspection_worker
      PRIVATE -pedantic -Wall -Wextra -Werror
    )
  elseif(MSVC)
    target_compile_options(ova_inspection_worker PRIVATE /W3)
  endif()
  install(TARGETS ova_inspection_worker RUNTIME DESTINATION ${CMAKE_INSTALL_BINDIR})
endif()

add_executable(
  ova_libaom_adapter_contract_smoke
  libaom_inspection_adapter.c
  test/libaom-patch-stub.c
  test/libaom-inspection-adapter-smoke.c
)
target_compile_features(ova_libaom_adapter_contract_smoke PRIVATE c_std_11)
target_compile_definitions(
  ova_libaom_adapter_contract_smoke
  PRIVATE OVA_LIBAOM_BUILD_ID="test-patched-fork-build-0000000000000001"
)
target_include_directories(ova_libaom_adapter_contract_smoke PRIVATE include)
if(CMAKE_C_COMPILER_ID MATCHES "GNU|Clang")
  target_compile_options(
    ova_libaom_adapter_contract_smoke
    PRIVATE -UNDEBUG -pedantic -Wall -Wextra -Werror
  )
elseif(MSVC)
  target_compile_options(ova_libaom_adapter_contract_smoke PRIVATE /UNDEBUG /W4 /WX)
endif()

add_executable(ova_worker_limits_smoke test/worker-limits-smoke.c worker_limits.c)
target_compile_features(ova_worker_limits_smoke PRIVATE c_std_11)
target_include_directories(ova_worker_limits_smoke PRIVATE include)
if(CMAKE_C_COMPILER_ID MATCHES "GNU|Clang")
  target_compile_options(
    ova_worker_limits_smoke
    PRIVATE -pedantic -Wall -Wextra -Werror
  )
elseif(MSVC)
  target_compile_options(ova_worker_limits_smoke PRIVATE /W4 /WX)
endif()

add_executable(ova_crash_after_stdin test/crash-after-stdin.c)
target_compile_features(ova_crash_after_stdin PRIVATE c_std_11)
if(CMAKE_C_COMPILER_ID MATCHES "GNU|Clang")
  target_compile_options(ova_crash_after_stdin PRIVATE -pedantic -Wall -Wextra -Werror)
elseif(MSVC)
  target_compile_options(ova_crash_after_stdin PRIVATE /W4 /WX)
endif()

add_executable(ova_worker_sandbox_smoke test/worker-sandbox-smoke.c worker_sandbox.c)
target_compile_features(ova_worker_sandbox_smoke PRIVATE c_std_11)
target_include_directories(ova_worker_sandbox_smoke PRIVATE include)
if(CMAKE_C_COMPILER_ID MATCHES "GNU|Clang")
  target_compile_options(
    ova_worker_sandbox_smoke
    PRIVATE -pedantic -Wall -Wextra -Werror
  )
elseif(MSVC)
  target_compile_options(ova_worker_sandbox_smoke PRIVATE /W4 /WX)
endif()

add_executable(
  ova_worker_parent_death_smoke
  test/worker-parent-death-smoke.c
  worker_sandbox.c
)
target_compile_features(ova_worker_parent_death_smoke PRIVATE c_std_11)
target_include_directories(ova_worker_parent_death_smoke PRIVATE include)
if(CMAKE_C_COMPILER_ID MATCHES "GNU|Clang")
  target_compile_options(
    ova_worker_parent_death_smoke
    PRIVATE -pedantic -Wall -Wextra -Werror
  )
elseif(MSVC)
  target_compile_options(ova_worker_parent_death_smoke PRIVATE /W4 /WX)
endif()

if(OVA_BUILD_FFMPEG_DEMUX)
install(
  TARGETS ova_ffmpeg_demux ova_ffmpeg_demux_worker
  LIBRARY DESTINATION ${CMAKE_INSTALL_LIBDIR}
  RUNTIME DESTINATION ${CMAKE_INSTALL_BINDIR}
)
endif()

# ---------------------------------------------------------------------------
# Multi-codec Block Inspectors (H.264 via FFmpeg, H.265 via libde265, VP9 via libvpx)
# ---------------------------------------------------------------------------

if(OVA_FFMPEG_INCLUDE_DIR AND OVA_FFMPEG_LIB_DIR)
  add_executable(ova_ff_block_inspector ova_ff_block_inspector.c)
  target_compile_features(ova_ff_block_inspector PRIVATE c_std_11)
  target_include_directories(ova_ff_block_inspector PRIVATE "${OVA_FFMPEG_INCLUDE_DIR}")
  find_library(OVA_AVFORMAT_LIB NAMES avformat avformat.lib PATHS "${OVA_FFMPEG_LIB_DIR}" NO_DEFAULT_PATH REQUIRED)
  find_library(OVA_AVCODEC_LIB NAMES avcodec avcodec.lib PATHS "${OVA_FFMPEG_LIB_DIR}" NO_DEFAULT_PATH REQUIRED)
  find_library(OVA_AVUTIL_LIB NAMES avutil avutil.lib PATHS "${OVA_FFMPEG_LIB_DIR}" NO_DEFAULT_PATH REQUIRED)
  target_link_libraries(ova_ff_block_inspector PRIVATE "${OVA_AVFORMAT_LIB}" "${OVA_AVCODEC_LIB}" "${OVA_AVUTIL_LIB}")
  if(UNIX)
    target_link_libraries(ova_ff_block_inspector PRIVATE m)
  endif()
  if(MSVC)
    target_compile_options(ova_ff_block_inspector PRIVATE /W3)
  else()
    target_compile_options(ova_ff_block_inspector PRIVATE -Wall -Wextra)
  endif()
  install(TARGETS ova_ff_block_inspector RUNTIME DESTINATION ${CMAKE_INSTALL_BINDIR})
elseif(OVA_BUILD_FFMPEG_DEMUX)
  add_executable(ova_ff_block_inspector ova_ff_block_inspector.c)
  target_compile_features(ova_ff_block_inspector PRIVATE c_std_11)
  target_link_libraries(ova_ff_block_inspector PRIVATE PkgConfig::FFMPEG)
  if(UNIX)
    target_link_libraries(ova_ff_block_inspector PRIVATE m)
  endif()
  if(CMAKE_C_COMPILER_ID MATCHES "GNU|Clang")
    target_compile_options(ova_ff_block_inspector PRIVATE -Wall -Wextra)
  endif()
  install(TARGETS ova_ff_block_inspector RUNTIME DESTINATION ${CMAKE_INSTALL_BINDIR})
endif()

if(OVA_LIBDE265_SOURCE_DIR AND OVA_LIBDE265_BUILD_DIR AND OVA_LIBDE265_LIBRARY)
  find_package(Threads REQUIRED)
  add_executable(ova_hevc_inspector ova_hevc_inspector.cpp)
  target_compile_features(ova_hevc_inspector PRIVATE cxx_std_17)
  target_compile_definitions(ova_hevc_inspector PRIVATE LIBDE265_STATIC_BUILD)
  target_include_directories(
    ova_hevc_inspector
    PRIVATE
      "${OVA_LIBDE265_SOURCE_DIR}"
      "${OVA_LIBDE265_BUILD_DIR}"
      "${OVA_LIBDE265_SOURCE_DIR}/libde265"
  )
  target_link_libraries(ova_hevc_inspector PRIVATE "${OVA_LIBDE265_LIBRARY}" Threads::Threads)
  if(MSVC)
    target_compile_options(ova_hevc_inspector PRIVATE /W3)
  else()
    target_compile_options(ova_hevc_inspector PRIVATE -Wall)
  endif()
  install(TARGETS ova_hevc_inspector RUNTIME DESTINATION ${CMAKE_INSTALL_BINDIR})
endif()

if(OVA_LIBVPX_SOURCE_DIR)
  set(OVA_VPX_GENERIC_CONFIG_DIR "${CMAKE_CURRENT_SOURCE_DIR}/third_party/libvpx-generic")
  set(OVA_LIBVPX_VP9_SOURCES
    "${OVA_VPX_GENERIC_CONFIG_DIR}/vpx_config.c"
    "${OVA_LIBVPX_SOURCE_DIR}/vpx/src/vpx_decoder.c"
    "${OVA_LIBVPX_SOURCE_DIR}/vpx/src/vpx_encoder.c"
    "${OVA_LIBVPX_SOURCE_DIR}/vpx/src/vpx_codec.c"
    "${OVA_LIBVPX_SOURCE_DIR}/vpx/src/vpx_image.c"
    "${OVA_LIBVPX_SOURCE_DIR}/vpx_mem/vpx_mem.c"
    "${OVA_LIBVPX_SOURCE_DIR}/vpx_scale/generic/vpx_scale.c"
    "${OVA_LIBVPX_SOURCE_DIR}/vpx_scale/generic/yv12config.c"
    "${OVA_LIBVPX_SOURCE_DIR}/vpx_scale/generic/yv12extend.c"
    "${OVA_LIBVPX_SOURCE_DIR}/vpx_scale/generic/gen_scalers.c"
    "${OVA_LIBVPX_SOURCE_DIR}/vpx_scale/vpx_scale_rtcd.c"
    "${OVA_LIBVPX_SOURCE_DIR}/vpx_dsp/prob.c"
    "${OVA_LIBVPX_SOURCE_DIR}/vpx_dsp/bitreader.c"
    "${OVA_LIBVPX_SOURCE_DIR}/vpx_dsp/bitreader_buffer.c"
    "${OVA_LIBVPX_SOURCE_DIR}/vpx_dsp/intrapred.c"
    "${OVA_LIBVPX_SOURCE_DIR}/vpx_dsp/vpx_convolve.c"
    "${OVA_LIBVPX_SOURCE_DIR}/vpx_dsp/loopfilter.c"
    "${OVA_LIBVPX_SOURCE_DIR}/vpx_dsp/inv_txfm.c"
    "${OVA_LIBVPX_SOURCE_DIR}/vpx_dsp/skin_detection.c"
    "${OVA_LIBVPX_SOURCE_DIR}/vpx_dsp/vpx_dsp_rtcd.c"
    "${OVA_LIBVPX_SOURCE_DIR}/vpx_util/vpx_thread.c"
    "${OVA_LIBVPX_SOURCE_DIR}/vpx_util/vpx_write_yuv_frame.c"
    "${OVA_LIBVPX_SOURCE_DIR}/vp9/vp9_iface_common.c"
    "${OVA_LIBVPX_SOURCE_DIR}/vp9/common/vp9_alloccommon.c"
    "${OVA_LIBVPX_SOURCE_DIR}/vp9/common/vp9_blockd.c"
    "${OVA_LIBVPX_SOURCE_DIR}/vp9/common/vp9_entropy.c"
    "${OVA_LIBVPX_SOURCE_DIR}/vp9/common/vp9_entropymode.c"
    "${OVA_LIBVPX_SOURCE_DIR}/vp9/common/vp9_entropymv.c"
    "${OVA_LIBVPX_SOURCE_DIR}/vp9/common/vp9_frame_buffers.c"
    "${OVA_LIBVPX_SOURCE_DIR}/vp9/common/vp9_idct.c"
    "${OVA_LIBVPX_SOURCE_DIR}/vp9/common/vp9_filter.c"
    "${OVA_LIBVPX_SOURCE_DIR}/vp9/common/vp9_pred_common.c"
    "${OVA_LIBVPX_SOURCE_DIR}/vp9/common/vp9_rtcd.c"
    "${OVA_LIBVPX_SOURCE_DIR}/vp9/common/vp9_scale.c"
    "${OVA_LIBVPX_SOURCE_DIR}/vp9/common/vp9_seg_common.c"
    "${OVA_LIBVPX_SOURCE_DIR}/vp9/common/vp9_tile_common.c"
    "${OVA_LIBVPX_SOURCE_DIR}/vp9/common/vp9_loopfilter.c"
    "${OVA_LIBVPX_SOURCE_DIR}/vp9/common/vp9_thread_common.c"
    "${OVA_LIBVPX_SOURCE_DIR}/vp9/common/vp9_mvref_common.c"
    "${OVA_LIBVPX_SOURCE_DIR}/vp9/common/vp9_quant_common.c"
    "${OVA_LIBVPX_SOURCE_DIR}/vp9/common/vp9_reconinter.c"
    "${OVA_LIBVPX_SOURCE_DIR}/vp9/common/vp9_reconintra.c"
    "${OVA_LIBVPX_SOURCE_DIR}/vp9/common/vp9_common_data.c"
    "${OVA_LIBVPX_SOURCE_DIR}/vp9/common/vp9_scan.c"
    "${OVA_LIBVPX_SOURCE_DIR}/vp9/vp9_dx_iface.c"
    "${OVA_LIBVPX_SOURCE_DIR}/vp9/decoder/vp9_decodemv.c"
    "${OVA_LIBVPX_SOURCE_DIR}/vp9/decoder/vp9_decodeframe.c"
    "${OVA_LIBVPX_SOURCE_DIR}/vp9/decoder/vp9_detokenize.c"
    "${OVA_LIBVPX_SOURCE_DIR}/vp9/decoder/vp9_decoder.c"
    "${OVA_LIBVPX_SOURCE_DIR}/vp9/decoder/vp9_dsubexp.c"
    "${OVA_LIBVPX_SOURCE_DIR}/vp9/decoder/vp9_job_queue.c"
  )
  add_library(ova_libvpx_vp9 STATIC ${OVA_LIBVPX_VP9_SOURCES})
  target_compile_features(ova_libvpx_vp9 PRIVATE c_std_99)
  target_include_directories(
    ova_libvpx_vp9
    PUBLIC
      "${OVA_VPX_GENERIC_CONFIG_DIR}"
      "${OVA_LIBVPX_SOURCE_DIR}"
  )
  if(MSVC)
    target_compile_options(ova_libvpx_vp9 PRIVATE /W0 /D_CRT_SECURE_NO_WARNINGS)
  else()
    target_compile_options(ova_libvpx_vp9 PRIVATE -w)
  endif()

  add_executable(ova_vp9_inspector ova_vp9_inspector.c)
  target_compile_features(ova_vp9_inspector PRIVATE c_std_99)
  target_link_libraries(ova_vp9_inspector PRIVATE ova_libvpx_vp9)
  if(UNIX)
    target_link_libraries(ova_vp9_inspector PRIVATE m)
  endif()
  if(MSVC)
    target_compile_options(ova_vp9_inspector PRIVATE /W3 /D_CRT_SECURE_NO_WARNINGS)
  else()
    target_compile_options(ova_vp9_inspector PRIVATE -Wall -Wextra)
  endif()
  install(TARGETS ova_vp9_inspector RUNTIME DESTINATION ${CMAKE_INSTALL_BINDIR})
endif()

set(OVA_OPENH264_SOURCE_DIR "" CACHE PATH "Path to OpenH264 source directory for ova_h264_inspector")
if(OVA_OPENH264_SOURCE_DIR)
  find_package(Threads REQUIRED)
  file(GLOB OVA_OPENH264_CORE_SOURCES "${OVA_OPENH264_SOURCE_DIR}/codec/decoder/core/src/*.cpp")
  file(GLOB OVA_OPENH264_COMMON_SOURCES "${OVA_OPENH264_SOURCE_DIR}/codec/common/src/*.cpp")
  add_library(
    ova_openh264_dec STATIC
    ${OVA_OPENH264_CORE_SOURCES}
    ${OVA_OPENH264_COMMON_SOURCES}
    "${OVA_OPENH264_SOURCE_DIR}/codec/decoder/plus/src/welsDecoderExt.cpp"
  )
  target_compile_features(ova_openh264_dec PRIVATE cxx_std_17)
  target_compile_definitions(ova_openh264_dec PRIVATE NO_DYNAMIC_VP NOMINMAX)
  target_include_directories(
    ova_openh264_dec
    PUBLIC
      "${OVA_OPENH264_SOURCE_DIR}/codec/api/wels"
      "${OVA_OPENH264_SOURCE_DIR}/codec/common/inc"
      "${OVA_OPENH264_SOURCE_DIR}/codec/decoder/core/inc"
      "${OVA_OPENH264_SOURCE_DIR}/codec/decoder/plus/inc"
  )
  if(MSVC)
    target_compile_options(ova_openh264_dec PRIVATE /W0 /D_CRT_SECURE_NO_WARNINGS)
  else()
    target_compile_options(ova_openh264_dec PRIVATE -w)
  endif()

  add_executable(ova_h264_inspector ova_h264_inspector.cpp)
  target_compile_features(ova_h264_inspector PRIVATE cxx_std_17)
  target_compile_definitions(ova_h264_inspector PRIVATE NO_DYNAMIC_VP NOMINMAX)
  target_link_libraries(ova_h264_inspector PRIVATE ova_openh264_dec Threads::Threads)
  if(MSVC)
    target_compile_options(ova_h264_inspector PRIVATE /W3 /D_CRT_SECURE_NO_WARNINGS)
  else()
    target_compile_options(ova_h264_inspector PRIVATE -Wall)
  endif()
  install(TARGETS ova_h264_inspector RUNTIME DESTINATION ${CMAKE_INSTALL_BINDIR})
endif()

install(DIRECTORY include/ DESTINATION ${CMAKE_INSTALL_INCLUDEDIR})
