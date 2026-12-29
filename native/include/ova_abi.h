#ifndef OVA_ABI_H
#define OVA_ABI_H

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#if defined(_WIN32)
#  if defined(OVA_ADAPTER_BUILD)
#    define OVA_API __declspec(dllexport)
#  else
#    define OVA_API __declspec(dllimport)
#  endif
#else
#  define OVA_API __attribute__((visibility("default")))
#endif

#define OVA_ABI_VERSION_V1 UINT32_C(1)
#define OVA_MAX_DIAGNOSTIC_BYTES_V1 UINT32_C(4096)
#define OVA_MAX_BLOCKS_PER_CHUNK_V1 UINT32_C(65536)
#define OVA_MAX_SAMPLE_BYTES_V1 UINT64_C(1073741824)
#define OVA_MAX_PROBE_BYTES_V1 UINT64_C(268435456)

typedef uint32_t ova_status_v1;

enum ova_status_code_v1 {
  OVA_STATUS_OK_V1 = 0,
  OVA_STATUS_END_V1 = 1,
  OVA_STATUS_CANCELLED_V1 = 2,
  OVA_STATUS_INVALID_ARGUMENT_V1 = 3,
  OVA_STATUS_UNSUPPORTED_V1 = 4,
  OVA_STATUS_MALFORMED_INPUT_V1 = 5,
  OVA_STATUS_RESOURCE_LIMIT_V1 = 6,
  OVA_STATUS_ADAPTER_ERROR_V1 = 7,
  OVA_STATUS_ABI_MISMATCH_V1 = 8
};

typedef struct ova_byte_range_v1 {
  uint64_t start;
  uint64_t length;
} ova_byte_range_v1;

typedef struct ova_bytes_v1 {
  const uint8_t *data;
  uint64_t length;
} ova_bytes_v1;

typedef struct ova_diagnostic_v1 {
  uint32_t struct_size;
  uint32_t status;
  const uint8_t *message_utf8;
  uint32_t message_bytes;
  uint32_t reserved;
} ova_diagnostic_v1;

/* message_utf8 is borrowed and remains valid only until the next call on the
 * same adapter object. It is never NUL-terminated by contract. */

typedef uint32_t (*ova_cancelled_fn_v1)(void *user_data);

typedef struct ova_call_context_v1 {
  uint32_t struct_size;
  uint32_t abi_version;
  uint64_t deadline_unix_ms;
  ova_cancelled_fn_v1 cancelled;
  void *user_data;
} ova_call_context_v1;

typedef struct ova_adapter_info_v1 {
  uint32_t struct_size;
  uint32_t abi_version;
  const uint8_t *name_utf8;
  uint32_t name_bytes;
  uint32_t reserved_0;
  const uint8_t *build_utf8;
  uint32_t build_bytes;
  uint32_t feature_flags;
} ova_adapter_info_v1;

/* Adapter info strings are borrowed, immutable process-lifetime bytes. */

#ifdef __cplusplus
}
#endif

#endif
