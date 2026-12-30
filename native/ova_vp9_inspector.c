/*
 * OpenVideoAnalyzer VP9 Block Inspector (libvpx)
 *
 * Decodes a VP9 IVF stream to displayed frame `frame_index` using libvpx
 * and exports real decoded coding block partitions (64x64 down to 4x4,
 * including 64x32, 32x64, 32x16, 16x32, 16x8, 8x16, 8x4, 4x8), prediction
 * modes (Intra DC/V/H/D45/D135/D117/D153/D207/D63/TM, Inter NEAREST/NEAR/
 * ZERO/NEW, Skip), 1/8-pel single & compound motion vectors, TX sizes,
 * segment IDs, and per-block QIndex values as JSON on stdout.
 *
 * Properly unpacks VP9 Annex-B superframes and snapshots per-DPB-buffer
 * coding blocks so `show_existing_frame` frames emit the exact coding
 * blocks of the displayed reference buffer rather than stale previous-frame
 * mode info.
 *
 * Usage:
 *   ova_vp9_inspector <ivf_path> <frame_index>
 */

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "vpx/vpx_decoder.h"
#include "vpx/vp8dx.h"
#include "vpx/internal/vpx_codec_internal.h"
#include "vp9/vp9_dx_iface.h"
#include "vp9/decoder/vp9_decoder.h"
#include "vp9/common/vp9_blockd.h"
#include "vp9/common/vp9_common_data.h"
#include "vp9/common/vp9_onyxc_int.h"
#include "vp9/common/vp9_quant_common.h"

#define OVA_VP9_MAX_FB_SLOTS 32

static uint32_t read_u32_le(const uint8_t *p) {
  return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

static const char *vp9_intra_mode_label(PREDICTION_MODE mode) {
  switch (mode) {
    case DC_PRED:   return "INTRA_0";
    case V_PRED:    return "INTRA_1";
    case H_PRED:    return "INTRA_2";
    case D45_PRED:  return "INTRA_3";
    case D135_PRED: return "INTRA_4";
    case D117_PRED: return "INTRA_5";
    case D153_PRED: return "INTRA_6";
    case D207_PRED: return "INTRA_7";
    case D63_PRED:  return "INTRA_8";
    case TM_PRED:   return "INTRA_12";
    default:        return "INTRA_0";
  }
}

static const char *vp9_inter_mode_label(PREDICTION_MODE mode, int is_compound) {
  switch (mode) {
    case NEARESTMV: return is_compound ? "NEAREST_NEARESTMV" : "NEARESTMV";
    case NEARMV:    return is_compound ? "NEAR_NEARMV" : "NEARMV";
    case ZEROMV:    return is_compound ? "ZERO_ZEROMV" : "ZEROMV";
    case NEWMV:     return is_compound ? "NEW_NEWMV" : "NEWMV";
    default:        return is_compound ? "COMPOUND" : "INTER";
  }
}

static const char *vp9_tx_size_label(TX_SIZE tx) {
  switch (tx) {
    case TX_4X4:   return "4x4";
    case TX_8X8:   return "8x8";
    case TX_16X16: return "16x16";
    case TX_32X32: return "32x32";
    default:       return "4x4";
  }
}

static const char *vp9_partition_label(int w, int h) {
  if (w == 64 && h == 64) return "none";
  if (w > h) return "horz";
  if (h > w) return "vert";
  return "split";
}

/*
 * Map VP9 logical reference frame to the analyzer's unified reference IDs
 * matching REFERENCE_NAMES = ["LAST", "LAST2", "LAST3", "GOLDEN", "BWDREF", "ALTREF2", "ALTREF"]:
 *   LAST_FRAME   -> 1 (LAST)
 *   GOLDEN_FRAME -> 4 (GOLDEN)
 *   ALTREF_FRAME -> 7 (ALTREF)
 */
static int map_vp9_reference_id(MV_REFERENCE_FRAME ref) {
  switch (ref) {
    case LAST_FRAME:   return 1;
    case GOLDEN_FRAME: return 4;
    case ALTREF_FRAME: return 7;
    default:           return 0;
  }
}

typedef struct {
  int x;
  int y;
  int w;
  int h;
  const char *partition;
  const char *mode;
  int skip;
  const char *intra_mode;
  const char *inter_mode;
  const char *tx_size;
  const char *compound_type;
  int segment_id;
  int qindex;
  int quant_delta;
  int mv_count;
  int refs[2];
  int mv_x[2];
  int mv_y[2];
} Vp9OutBlock;

typedef struct {
  Vp9OutBlock *items;
  int count;
  int capacity;
  int width;
  int height;
  int base_qindex;
  int any_mv;
  const char *frame_type;
  int valid;
} Vp9FrameSnapshot;

static void snapshot_free(Vp9FrameSnapshot *snap) {
  if (!snap) return;
  free(snap->items);
  memset(snap, 0, sizeof(*snap));
}

static int snapshot_push(Vp9FrameSnapshot *snap, const Vp9OutBlock *b) {
  if (snap->count >= snap->capacity) {
    int cap = snap->capacity ? snap->capacity * 2 : 1024;
    Vp9OutBlock *next = (Vp9OutBlock *)realloc(snap->items, (size_t)cap * sizeof(Vp9OutBlock));
    if (!next) return 0;
    snap->items = next;
    snap->capacity = cap;
  }
  snap->items[snap->count++] = *b;
  return 1;
}

static int emit_clipped(Vp9FrameSnapshot *snap, Vp9OutBlock b, int frame_w, int frame_h) {
  if (b.x >= frame_w || b.y >= frame_h) return 1;
  if (b.x + b.w > frame_w) b.w = frame_w - b.x;
  if (b.y + b.h > frame_h) b.h = frame_h - b.y;
  if (b.w <= 0 || b.h <= 0) return 1;
  return snapshot_push(snap, &b);
}

static int capture_vp9_frame(const VP9_COMMON *cm, Vp9FrameSnapshot *out) {
  snapshot_free(out);
  int frame_w = cm->width;
  int frame_h = cm->height;
  int mi_rows = cm->mi_rows;
  int mi_cols = cm->mi_cols;
  int mi_stride = cm->mi_stride;
  if (frame_w <= 0 || frame_h <= 0 || mi_rows <= 0 || mi_cols <= 0 || !cm->mi_grid_visible) {
    return 0;
  }

  uint8_t *visited = (uint8_t *)calloc((size_t)(mi_rows * mi_cols), 1);
  if (!visited) return 0;

  out->width = frame_w;
  out->height = frame_h;
  out->base_qindex = cm->base_qindex;
  out->frame_type = (cm->frame_type == KEY_FRAME) ? "KEY"
    : (cm->intra_only ? "INTRA_ONLY" : "INTER");
  out->any_mv = 0;

  for (int r = 0; r < mi_rows; r++) {
    for (int c = 0; c < mi_cols; c++) {
      if (visited[r * mi_cols + c]) continue;
      const MODE_INFO *mi = cm->mi_grid_visible[r * mi_stride + c];
      if (!mi) continue;

      BLOCK_SIZE bsize = mi->sb_type;
      if (bsize >= BLOCK_SIZES) bsize = BLOCK_8X8;

      int mi_w = num_8x8_blocks_wide_lookup[bsize];
      int mi_h = num_8x8_blocks_high_lookup[bsize];
      if (mi_w < 1) mi_w = 1;
      if (mi_h < 1) mi_h = 1;

      for (int dr = 0; dr < mi_h && (r + dr) < mi_rows; dr++) {
        for (int dc = 0; dc < mi_w && (c + dc) < mi_cols; dc++) {
          visited[(r + dr) * mi_cols + (c + dc)] = 1;
        }
      }

      int seg_id = mi->segment_id;
      if (seg_id < 0 || seg_id > 7) seg_id = 0;
      int qindex = vp9_get_qindex(&cm->seg, seg_id, cm->base_qindex);
      if (qindex < 0) qindex = 0;
      if (qindex > 255) qindex = 255;
      int qdelta = qindex - cm->base_qindex;
      int is_inter = is_inter_block(mi);
      int is_comp = is_inter && has_second_ref(mi);
      int is_skip = mi->skip ? 1 : 0;
      const char *tx_lbl = vp9_tx_size_label(mi->tx_size);

      int x0 = c * 8;
      int y0 = r * 8;

      if (bsize < BLOCK_8X8) {
        /* Sub-8x8 blocks: BLOCK_4X4 (4 blocks), BLOCK_4X8 (2), BLOCK_8X4 (2) */
        int sub_count = (bsize == BLOCK_4X4) ? 4 : 2;
        static const int dx4[4] = {0, 4, 0, 4};
        static const int dy4[4] = {0, 0, 4, 4};
        static const int sub_idx_4x8[2] = {0, 1};
        static const int sub_idx_8x4[2] = {0, 2};
        for (int k = 0; k < sub_count; k++) {
          int bmi_idx = (bsize == BLOCK_4X4) ? k
            : (bsize == BLOCK_4X8 ? sub_idx_4x8[k] : sub_idx_8x4[k]);
          int sx = (bsize == BLOCK_4X4) ? dx4[k] : (bsize == BLOCK_4X8 ? k * 4 : 0);
          int sy = (bsize == BLOCK_4X4) ? dy4[k] : (bsize == BLOCK_8X4 ? k * 4 : 0);
          int bw = (bsize == BLOCK_8X4) ? 8 : 4;
          int bh = (bsize == BLOCK_4X8) ? 8 : 4;

          Vp9OutBlock b;
          memset(&b, 0, sizeof(b));
          b.x = x0 + sx;
          b.y = y0 + sy;
          b.w = bw;
          b.h = bh;
          b.partition = vp9_partition_label(bw, bh);
          /* Keep intra blocks as mode="intra" even when coeff skip=1 */
          b.mode = (is_inter && is_skip) ? "skip" : (is_inter ? "inter" : "intra");
          b.skip = is_skip;
          b.tx_size = "4x4";
          b.segment_id = seg_id;
          b.qindex = qindex;
          b.quant_delta = qdelta;

          PREDICTION_MODE sub_mode = mi->bmi[bmi_idx].as_mode;
          if (!is_inter) {
            b.intra_mode = vp9_intra_mode_label(sub_mode);
          } else {
            b.inter_mode = vp9_inter_mode_label(sub_mode, is_comp);
            b.compound_type = is_comp ? "COMPOUND" : NULL;
            b.mv_count = is_comp ? 2 : 1;
            b.refs[0] = map_vp9_reference_id(mi->ref_frame[0]);
            b.mv_x[0] = mi->bmi[bmi_idx].as_mv[0].as_mv.col;
            b.mv_y[0] = mi->bmi[bmi_idx].as_mv[0].as_mv.row;
            if (is_comp) {
              b.refs[1] = map_vp9_reference_id(mi->ref_frame[1]);
              b.mv_x[1] = mi->bmi[bmi_idx].as_mv[1].as_mv.col;
              b.mv_y[1] = mi->bmi[bmi_idx].as_mv[1].as_mv.row;
            }
            out->any_mv = 1;
          }
          if (!emit_clipped(out, b, frame_w, frame_h)) goto fail;
        }
      } else {
        int bw = mi_w * 8;
        int bh = mi_h * 8;
        Vp9OutBlock b;
        memset(&b, 0, sizeof(b));
        b.x = x0;
        b.y = y0;
        b.w = bw;
        b.h = bh;
        b.partition = vp9_partition_label(bw, bh);
        b.mode = (is_inter && is_skip) ? "skip" : (is_inter ? "inter" : "intra");
        b.skip = is_skip;
        b.tx_size = tx_lbl;
        b.segment_id = seg_id;
        b.qindex = qindex;
        b.quant_delta = qdelta;

        if (!is_inter) {
          b.intra_mode = vp9_intra_mode_label(mi->mode);
        } else {
          b.inter_mode = vp9_inter_mode_label(mi->mode, is_comp);
          b.compound_type = is_comp ? "COMPOUND" : NULL;
          b.mv_count = is_comp ? 2 : 1;
          b.refs[0] = map_vp9_reference_id(mi->ref_frame[0]);
          b.mv_x[0] = mi->mv[0].as_mv.col;
          b.mv_y[0] = mi->mv[0].as_mv.row;
          if (is_comp) {
            b.refs[1] = map_vp9_reference_id(mi->ref_frame[1]);
            b.mv_x[1] = mi->mv[1].as_mv.col;
            b.mv_y[1] = mi->mv[1].as_mv.row;
          }
          out->any_mv = 1;
        }
        if (!emit_clipped(out, b, frame_w, frame_h)) goto fail;
      }
    }
  }

  free(visited);
  out->valid = 1;
  return 1;

fail:
  snapshot_free(out);
  free(visited);
  return 0;
}

static void emit_snapshot_json(const Vp9FrameSnapshot *snap, int frame_index, int show_existing) {
  printf("{\"codec\":\"vp9\",\"producer\":\"ova-vp9-libvpx\",\"frameIndex\":%d,", frame_index);
  printf("\"width\":%d,\"height\":%d,\"frameType\":\"%s\",\"showExistingFrame\":%s,\"qpMax\":255,\"baseQp\":%d,",
         snap->width, snap->height, snap->frame_type ? snap->frame_type : "INTER",
         show_existing ? "true" : "false", snap->base_qindex);
  printf("\"features\":[\"partition\",\"mode\",\"qindex\"");
  if (snap->any_mv) printf(",\"motion-vector\"");
  printf("],\"blocks\":[");

  for (int i = 0; i < snap->count; i++) {
    const Vp9OutBlock *b = &snap->items[i];
    if (i > 0) putchar(',');
    printf("{\"blockId\":%d,\"plane\":0,\"x\":%d,\"y\":%d,\"width\":%d,\"height\":%d,\"partition\":\"%s\",\"mode\":\"%s\",\"skip\":%s,\"segmentId\":%d,\"qindex\":%d,\"quantDelta\":%d",
           i, b->x, b->y, b->w, b->h, b->partition, b->mode, b->skip ? "true" : "false",
           b->segment_id, b->qindex, b->quant_delta);
    if (b->intra_mode) printf(",\"intraMode\":\"%s\"", b->intra_mode);
    if (b->inter_mode) printf(",\"interMode\":\"%s\"", b->inter_mode);
    if (b->tx_size) printf(",\"txSize\":\"%s\"", b->tx_size);
    if (b->compound_type) printf(",\"compoundType\":\"%s\"", b->compound_type);
    if (b->mv_count > 0) {
      printf(",\"refs\":[%d", b->refs[0]);
      if (b->mv_count > 1) printf(",%d", b->refs[1]);
      printf("],\"mv\":[{\"x\":%d,\"y\":%d,\"precision\":\"1/8 pel\"}", b->mv_x[0], b->mv_y[0]);
      if (b->mv_count > 1) {
        printf(",{\"x\":%d,\"y\":%d,\"precision\":\"1/8 pel\"}", b->mv_x[1], b->mv_y[1]);
      }
      putchar(']');
    } else {
      printf(",\"refs\":[],\"mv\":[]");
    }
    putchar('}');
  }
  printf("]}\n");
}

/*
 * Unpack VP9 Annex-B superframe into up to 8 subframe slices so each hidden
 * alt-ref and shown frame is decoded individually and can be snapshotted into
 * its DPB buffer slot.
 */
static int split_vp9_superframe(
  const uint8_t *data,
  size_t data_sz,
  const uint8_t *slices[8],
  size_t slice_sizes[8]
) {
  if (data_sz == 0) return 0;
  uint8_t marker = data[data_sz - 1];
  if ((marker & 0xe0u) == 0xc0u) {
    uint32_t frames = (marker & 0x07u) + 1u;
    uint32_t mag = ((marker >> 3) & 0x03u) + 1u;
    size_t index_sz = 2u + (size_t)frames * (size_t)mag;
    if (data_sz >= index_sz && data[data_sz - index_sz] == marker) {
      const uint8_t *p = data + data_sz - index_sz + 1;
      size_t payload_limit = data_sz - index_sz;
      size_t offset = 0;
      int valid = 1;
      for (uint32_t i = 0; i < frames; i++) {
        size_t sz = 0;
        for (uint32_t b = 0; b < mag; b++) {
          sz |= ((size_t)p[b]) << (8u * b);
        }
        p += mag;
        if (sz == 0 || offset + sz > payload_limit) {
          valid = 0;
          break;
        }
        slices[i] = data + offset;
        slice_sizes[i] = sz;
        offset += sz;
      }
      if (valid) return (int)frames;
    }
  }
  slices[0] = data;
  slice_sizes[0] = data_sz;
  return 1;
}

int main(int argc, char **argv) {
  if (argc < 3) {
    fprintf(stderr, "Usage: %s <ivf_path> <frame_index>\n", argv[0]);
    return 2;
  }

  const char *input_path = argv[1];
  char *endp = NULL;
  long target_l = strtol(argv[2], &endp, 10);
  if (!endp || *endp != '\0' || target_l < 0 || target_l > 10000000L) {
    fprintf(stderr, "Invalid frame index: %s\n", argv[2]);
    return 2;
  }
  int target_frame = (int)target_l;

  FILE *fh = fopen(input_path, "rb");
  if (!fh) {
    fprintf(stderr, "Failed to open VP9 IVF file: %s\n", input_path);
    return 1;
  }

  uint8_t ivf_hdr[32];
  if (fread(ivf_hdr, 1, 32, fh) != 32 || memcmp(ivf_hdr, "DKIF", 4) != 0) {
    fprintf(stderr, "Input is not a valid IVF file\n");
    fclose(fh);
    return 1;
  }

  vpx_codec_ctx_t codec;
  vpx_codec_dec_cfg_t cfg = { 1, 0, 0 };
  if (vpx_codec_dec_init(&codec, vpx_codec_vp9_dx(), &cfg, 0) != VPX_CODEC_OK) {
    fprintf(stderr, "Failed to initialize libvpx VP9 decoder\n");
    fclose(fh);
    return 1;
  }

  Vp9FrameSnapshot slot_cache[OVA_VP9_MAX_FB_SLOTS];
  memset(slot_cache, 0, sizeof(slot_cache));

  uint8_t *frame_buf = NULL;
  size_t frame_cap = 0;
  int decoded_index = 0;
  int found = 0;

  while (!found) {
    uint8_t fhdr[12];
    if (fread(fhdr, 1, 12, fh) != 12) break;
    uint32_t frame_size = read_u32_le(fhdr);
    if (frame_size > 64U * 1024U * 1024U) {
      fprintf(stderr, "IVF frame too large: %u\n", frame_size);
      break;
    }
    if (frame_size > frame_cap) {
      uint8_t *next = (uint8_t *)realloc(frame_buf, frame_size ? frame_size : 1);
      if (!next) break;
      frame_buf = next;
      frame_cap = frame_size;
    }
    if (frame_size > 0 && fread(frame_buf, 1, frame_size, fh) != frame_size) break;

    const uint8_t *sub_ptrs[8];
    size_t sub_sizes[8];
    int sub_count = split_vp9_superframe(frame_buf, frame_size, sub_ptrs, sub_sizes);

    for (int s = 0; s < sub_count && !found; s++) {
      if (vpx_codec_decode(&codec, sub_ptrs[s], (unsigned int)sub_sizes[s], NULL, 0) != VPX_CODEC_OK) {
        fprintf(stderr, "VP9 decode error: %s\n", vpx_codec_error_detail(&codec));
        continue;
      }

      struct vpx_codec_alg_priv *priv = (struct vpx_codec_alg_priv *)codec.priv;
      const VP9_COMMON *cm = (priv && priv->pbi) ? &priv->pbi->common : NULL;

      /* Snapshot coded blocks into the active buffer pool slot whenever a real frame was decoded */
      int fb_idx = (cm != NULL) ? cm->new_fb_idx : -1;
      int is_show_existing = (cm != NULL) ? (cm->show_existing_frame ? 1 : 0) : 0;
      if (cm && !is_show_existing && fb_idx >= 0 && fb_idx < OVA_VP9_MAX_FB_SLOTS) {
        capture_vp9_frame(cm, &slot_cache[fb_idx]);
      }

      vpx_codec_iter_t iter = NULL;
      while (vpx_codec_get_frame(&codec, &iter) != NULL) {
        if (decoded_index == target_frame) {
          if (cm) {
            if (is_show_existing && fb_idx >= 0 && fb_idx < OVA_VP9_MAX_FB_SLOTS && slot_cache[fb_idx].valid) {
              emit_snapshot_json(&slot_cache[fb_idx], target_frame, 1);
              found = 1;
            } else if (!is_show_existing && fb_idx >= 0 && fb_idx < OVA_VP9_MAX_FB_SLOTS && slot_cache[fb_idx].valid) {
              emit_snapshot_json(&slot_cache[fb_idx], target_frame, 0);
              found = 1;
            } else {
              Vp9FrameSnapshot tmp;
              memset(&tmp, 0, sizeof(tmp));
              if (capture_vp9_frame(cm, &tmp)) {
                emit_snapshot_json(&tmp, target_frame, is_show_existing);
                found = 1;
              }
              snapshot_free(&tmp);
            }
          }
          break;
        }
        decoded_index++;
      }
    }
  }

  for (int i = 0; i < OVA_VP9_MAX_FB_SLOTS; i++) {
    snapshot_free(&slot_cache[i]);
  }
  free(frame_buf);
  vpx_codec_destroy(&codec);
  fclose(fh);

  if (!found) {
    fprintf(stderr, "VP9 frame %d not found (decoded %d frames)\n", target_frame, decoded_index);
    return 4;
  }
  return 0;
}
