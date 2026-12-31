/*
 * OpenVideoAnalyzer FFmpeg Block Inspector (H.264 & VP9)
 *
 * Extracts real decoded block partitions, macroblock prediction modes,
 * sub-macroblock motion vectors, and per-block QP / QIndex values for a
 * single displayed frame using libavformat + libavcodec official APIs:
 *   - AV_CODEC_EXPORT_DATA_MVS (AVMotionVector: real H.264 inter sub-MB partitions & MVs)
 *   - AV_CODEC_EXPORT_DATA_VIDEO_ENC_PARAMS (AVVideoEncParams: real VP9 64x64..4x4 blocks
 *     and H.264 per-MB QP deltas)
 *   - FF_DEBUG_MB_TYPE | FF_DEBUG_QP (real H.264 I_4x4 / I_16x16 / I_PCM / SKIP /
 *     Direct / L0 / L1 / Bi macroblock types & partitions via av_log callback)
 *
 * Usage:
 *   ova_ff_block_inspector <input_path> <frame_index> [--codec h264|vp9|auto]
 */

#include <ctype.h>
#include <math.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include <libavcodec/avcodec.h>
#include <libavformat/avformat.h>
#include <libavutil/avutil.h>
#include <libavutil/frame.h>
#include <libavutil/log.h>
#include <libavutil/motion_vector.h>
#include <libavutil/video_enc_params.h>

typedef struct {
  int qp;
  char type_ch;
  char part_ch;
  char flag_ch;
  int valid;
} MbCell;

typedef struct {
  char pict_type;
  int mb_cols;
  int mb_rows;
  int row_count;
  MbCell *cells;
  int capacity;
} DebugFrame;

typedef struct {
  AVCodecContext *target_ctx;
  int active;
  char line_buf[65536];
  size_t line_len;
  DebugFrame current;
  DebugFrame last_completed;
  int has_last_completed;
} LogCaptureState;

static LogCaptureState g_log_state;

static void debug_frame_reset(DebugFrame *df) {
  df->pict_type = '?';
  df->mb_cols = 0;
  df->mb_rows = 0;
  df->row_count = 0;
}

static void debug_frame_free(DebugFrame *df) {
  free(df->cells);
  df->cells = NULL;
  df->capacity = 0;
  debug_frame_reset(df);
}

static int debug_frame_ensure(DebugFrame *df, int needed) {
  if (needed <= df->capacity) return 1;
  int new_cap = df->capacity ? df->capacity * 2 : 4096;
  while (new_cap < needed) new_cap *= 2;
  MbCell *next = (MbCell *)realloc(df->cells, (size_t)new_cap * sizeof(MbCell));
  if (!next) return 0;
  df->cells = next;
  df->capacity = new_cap;
  return 1;
}

static void debug_frame_copy(DebugFrame *dst, const DebugFrame *src) {
  int count = src->mb_cols * src->row_count;
  if (count <= 0) return;
  if (!debug_frame_ensure(dst, count)) return;
  dst->pict_type = src->pict_type;
  dst->mb_cols = src->mb_cols;
  dst->mb_rows = src->row_count;
  dst->row_count = src->row_count;
  memcpy(dst->cells, src->cells, (size_t)count * sizeof(MbCell));
}

static int is_mb_type_char(char c) {
  switch (c) {
    case 'i': case 'I': case 'P': case 'S': case 'd': case 'D':
    case '>': case '<': case 'X': case 'A': case 'g': case '?':
      return 1;
    default:
      return 0;
  }
}

static int is_mb_part_char(char c) {
  return c == ' ' || c == '-' || c == '|' || c == '+' || c == '=' || c == ':';
}

static void parse_debug_line(LogCaptureState *st, const char *line, size_t len) {
  while (len > 0 && (line[len - 1] == '\n' || line[len - 1] == '\r')) {
    len--;
  }
  if (len == 0) return;

  const char *marker = "New frame, type: ";
  size_t marker_len = strlen(marker);
  if (len >= marker_len && strncmp(line, marker, marker_len) == 0) {
    if (st->current.row_count > 0 && st->current.mb_cols > 0) {
      debug_frame_copy(&st->last_completed, &st->current);
      st->has_last_completed = 1;
    }
    debug_frame_reset(&st->current);
    st->current.pict_type = (len > marker_len) ? line[marker_len] : '?';
    return;
  }

  /* FFmpeg 8 prefixes each row with a variable-width row coordinate. */
  if (len < 4) return;
  int expected_cols = st->current.mb_cols;
  int cols = 0;
  size_t pos = 0;
  while (pos + 3 <= len && pos < 16) {
    char c0 = line[pos];
    char c1 = line[pos + 1];
    char c2 = line[pos + 2];
    if ((c0 == ' ' || c0 == '-' || isdigit((unsigned char)c0))
        && isdigit((unsigned char)c1) && is_mb_type_char(c2)) break;
    pos++;
  }
  for (size_t i = 0; i < pos; i++) {
    if (line[i] != ' ' && !isdigit((unsigned char)line[i])) return;
  }
  MbCell row_tmp[1024];
  while (pos + 3 <= len && cols < 1024) {
    char c0 = line[pos];
    char c1 = line[pos + 1];
    char c2 = line[pos + 2];
    if (!((c0 == ' ' || c0 == '-' || isdigit((unsigned char)c0)) && isdigit((unsigned char)c1))) {
      return;
    }
    if (!is_mb_type_char(c2)) {
      return;
    }
    char c3 = (pos + 3 < len) ? line[pos + 3] : ' ';
    char c4 = (pos + 4 < len) ? line[pos + 4] : ' ';
    if (!is_mb_part_char(c3)) return;
    int qp = (c0 == '-') ? -(c1 - '0') : ((c0 == ' ') ? 0 : (c0 - '0') * 10) + (c1 - '0');
    row_tmp[cols].qp = qp;
    row_tmp[cols].type_ch = c2;
    row_tmp[cols].part_ch = c3;
    row_tmp[cols].flag_ch = c4;
    row_tmp[cols].valid = 1;
    cols++;
    pos += 5;
  }

  if (cols == 0) return;
  if (expected_cols > 0 && cols != expected_cols) return;
  if (st->current.mb_cols == 0) st->current.mb_cols = cols;

  int offset = st->current.row_count * st->current.mb_cols;
  if (!debug_frame_ensure(&st->current, offset + cols)) return;
  memcpy(st->current.cells + offset, row_tmp, (size_t)cols * sizeof(MbCell));
  st->current.row_count += 1;
  st->current.mb_rows = st->current.row_count;
}

static void capture_av_log_callback(void *ptr, int level, const char *fmt, va_list vl) {
  if (!g_log_state.active) return;
  if (ptr != g_log_state.target_ctx) return;
  if (level > AV_LOG_DEBUG) return;

  char chunk[4096];
  int n = vsnprintf(chunk, sizeof(chunk), fmt, vl);
  if (n <= 0) return;
  size_t count = (size_t)n;
  if (count >= sizeof(chunk)) count = sizeof(chunk) - 1;

  for (size_t i = 0; i < count; i++) {
    char ch = chunk[i];
    if (g_log_state.line_len + 1 < sizeof(g_log_state.line_buf)) {
      g_log_state.line_buf[g_log_state.line_len++] = ch;
    }
    if (ch == '\n') {
      g_log_state.line_buf[g_log_state.line_len] = '\0';
      parse_debug_line(&g_log_state, g_log_state.line_buf, g_log_state.line_len);
      g_log_state.line_len = 0;
    }
  }
}

typedef struct {
  int x;
  int y;
  int w;
  int h;
  int has_l0;
  int has_l1;
  int mv_x[2];
  int mv_y[2];
} GroupedMvBlock;

typedef struct {
  int x;
  int y;
  int w;
  int h;
  const char *partition;
  const char *mode;
  const char *intra_mode;
  const char *inter_mode;
  const char *tx_size;
  const char *compound_type;
  int skip;
  int has_qp;
  int qp;
  int has_quant_delta;
  int quant_delta;
  int mv_count;
  int refs[2];
  int mv_x[2];
  int mv_y[2];
} OutputBlock;

typedef struct {
  OutputBlock *items;
  int count;
  int capacity;
} OutputBlockList;

static int block_list_push(OutputBlockList *list, const OutputBlock *blk) {
  if (list->count >= list->capacity) {
    int new_cap = list->capacity ? list->capacity * 2 : 1024;
    OutputBlock *next = (OutputBlock *)realloc(list->items, (size_t)new_cap * sizeof(OutputBlock));
    if (!next) return 0;
    list->items = next;
    list->capacity = new_cap;
  }
  list->items[list->count++] = *blk;
  return 1;
}

static int scale_mv_to_qpel(int32_t motion_v, uint16_t scale) {
  if (scale == 0 || scale == 4) return (int)motion_v;
  double scaled = ((double)motion_v * 4.0) / (double)scale;
  return (int)llround(scaled);
}

static const char *h264_partition_for_size(int w, int h) {
  if (w == 16 && h == 16) return "none";
  if (w == 16 && h == 8) return "horz";
  if (w == 8 && h == 16) return "vert";
  return "split";
}

static const char *vp9_partition_for_size(int w, int h) {
  if (w == h) return (w >= 64) ? "none" : "split";
  if (w > h) return "horz";
  return "vert";
}

static int emit_clipped_block(OutputBlockList *list, OutputBlock blk, int frame_w, int frame_h) {
  if (blk.x < 0) {
    blk.w += blk.x;
    blk.x = 0;
  }
  if (blk.y < 0) {
    blk.h += blk.y;
    blk.y = 0;
  }
  if (blk.x >= frame_w || blk.y >= frame_h) return 1;
  if (blk.x + blk.w > frame_w) blk.w = frame_w - blk.x;
  if (blk.y + blk.h > frame_h) blk.h = frame_h - blk.y;
  if (blk.w <= 0 || blk.h <= 0) return 1;
  return block_list_push(list, &blk);
}

static int build_h264_blocks(
    const AVFrame *frame,
    const DebugFrame *df,
    OutputBlockList *out,
    int *out_base_qp,
    int *out_has_base_qp,
    int *out_has_mv,
    int *out_has_mode,
    int *out_has_qp
) {
  int frame_w = frame->width;
  int frame_h = frame->height;
  int mb_cols = (frame_w + 15) / 16;
  int mb_rows = (frame_h + 15) / 16;
  int mb_total = mb_cols * mb_rows;

  int *mb_qp = (int *)malloc((size_t)mb_total * sizeof(int));
  int *mb_qp_valid = (int *)calloc((size_t)mb_total, sizeof(int));
  if (!mb_qp || !mb_qp_valid) {
    free(mb_qp);
    free(mb_qp_valid);
    return 0;
  }

  int base_qp = 0;
  int has_base_qp = 0;

  /* 1. Extract per-MB QP from AV_FRAME_DATA_VIDEO_ENC_PARAMS */
  const AVFrameSideData *sd_enc = av_frame_get_side_data(frame, AV_FRAME_DATA_VIDEO_ENC_PARAMS);
  if (sd_enc && sd_enc->size >= sizeof(AVVideoEncParams)) {
    const AVVideoEncParams *par = (const AVVideoEncParams *)sd_enc->data;
    base_qp = par->qp;
    has_base_qp = 1;
    for (unsigned int i = 0; i < par->nb_blocks; i++) {
      const AVVideoBlockParams *bp = av_video_enc_params_block((AVVideoEncParams *)par, i);
      int mx = bp->src_x / 16;
      int my = bp->src_y / 16;
      if (mx >= 0 && mx < mb_cols && my >= 0 && my < mb_rows) {
        int idx = my * mb_cols + mx;
        int q = base_qp + bp->delta_qp;
        if (q < 0) q = 0;
        if (q > 51) q = 51;
        mb_qp[idx] = q;
        mb_qp_valid[idx] = 1;
      }
    }
  }

  /* Fallback QP from debug frame if AVVideoEncParams was absent */
  int df_matches = (df && df->mb_cols == mb_cols && df->row_count == mb_rows);
  if (df_matches) {
    long long qp_sum = 0;
    int qp_cnt = 0;
    for (int i = 0; i < mb_total; i++) {
      if (df->cells[i].valid) {
        if (!mb_qp_valid[i]) {
          int q = df->cells[i].qp;
          if (q < 0) q = 0;
          if (q > 51) q = 51;
          mb_qp[i] = q;
          mb_qp_valid[i] = 1;
        }
        qp_sum += mb_qp[i];
        qp_cnt++;
      }
    }
    if (!has_base_qp && qp_cnt > 0) {
      base_qp = (int)((qp_sum + qp_cnt / 2) / qp_cnt);
      has_base_qp = 1;
    }
  }

  /* 2. Group AVMotionVector entries into unique sub-MB blocks */
  const AVFrameSideData *sd_mv = av_frame_get_side_data(frame, AV_FRAME_DATA_MOTION_VECTORS);
  GroupedMvBlock *mv_blocks = NULL;
  int mv_block_count = 0;
  int mv_block_cap = 0;
  int *mb_mv_head = (int *)malloc((size_t)mb_total * sizeof(int));
  int *mv_next = NULL;
  if (!mb_mv_head) {
    free(mb_qp);
    free(mb_qp_valid);
    return 0;
  }
  for (int i = 0; i < mb_total; i++) mb_mv_head[i] = -1;

  if (sd_mv && sd_mv->size >= sizeof(AVMotionVector)) {
    const AVMotionVector *mvs = (const AVMotionVector *)sd_mv->data;
    int mv_count = (int)(sd_mv->size / sizeof(AVMotionVector));
    mv_block_cap = mv_count > 0 ? mv_count : 1;
    mv_blocks = (GroupedMvBlock *)calloc((size_t)mv_block_cap, sizeof(GroupedMvBlock));
    mv_next = (int *)malloc((size_t)mv_block_cap * sizeof(int));
    if (!mv_blocks || !mv_next) {
      free(mb_qp);
      free(mb_qp_valid);
      free(mb_mv_head);
      free(mv_blocks);
      free(mv_next);
      return 0;
    }

    for (int i = 0; i < mv_count; i++) {
      const AVMotionVector *m = &mvs[i];
      if (m->w == 0 || m->h == 0) continue;
      int bx = (int)m->dst_x - ((int)m->w / 2);
      int by = (int)m->dst_y - ((int)m->h / 2);
      if (bx < 0) bx = 0;
      if (by < 0) by = 0;
      int mx = bx / 16;
      int my = by / 16;
      if (mx < 0 || mx >= mb_cols || my < 0 || my >= mb_rows) continue;
      int mb_idx = my * mb_cols + mx;

      int dx_qpel = scale_mv_to_qpel(m->motion_x, m->motion_scale);
      int dy_qpel = scale_mv_to_qpel(m->motion_y, m->motion_scale);
      int list_idx = (m->source > 0) ? 1 : 0;

      /* Search existing bucket for same (bx, by, w, h) to merge L0+L1 bi-pred */
      int found = -1;
      for (int cur = mb_mv_head[mb_idx]; cur != -1; cur = mv_next[cur]) {
        if (mv_blocks[cur].x == bx && mv_blocks[cur].y == by &&
            mv_blocks[cur].w == (int)m->w && mv_blocks[cur].h == (int)m->h) {
          found = cur;
          break;
        }
      }
      if (found == -1) {
        found = mv_block_count++;
        mv_blocks[found].x = bx;
        mv_blocks[found].y = by;
        mv_blocks[found].w = (int)m->w;
        mv_blocks[found].h = (int)m->h;
        mv_blocks[found].has_l0 = 0;
        mv_blocks[found].has_l1 = 0;
        mv_next[found] = mb_mv_head[mb_idx];
        mb_mv_head[mb_idx] = found;
      }
      if (list_idx == 0) {
        mv_blocks[found].has_l0 = 1;
        mv_blocks[found].mv_x[0] = dx_qpel;
        mv_blocks[found].mv_y[0] = dy_qpel;
      } else {
        mv_blocks[found].has_l1 = 1;
        mv_blocks[found].mv_x[1] = dx_qpel;
        mv_blocks[found].mv_y[1] = dy_qpel;
      }
    }
  }

  /* 3. Emit blocks per macroblock combining MB type + AVMotionVector + QP */
  int any_mv = 0;
  int any_mode = 0;
  int any_qp = 0;
  int is_intra_frame = (frame->pict_type == AV_PICTURE_TYPE_I);

  for (int my = 0; my < mb_rows; my++) {
    for (int mx = 0; mx < mb_cols; mx++) {
      int mb_idx = my * mb_cols + mx;
      int x0 = mx * 16;
      int y0 = my * 16;
      int has_q = mb_qp_valid[mb_idx];
      int q = has_q ? mb_qp[mb_idx] : base_qp;
      if (has_q) any_qp = 1;

      char type_ch = '?';
      char part_ch = ' ';
      if (df_matches && df->cells[mb_idx].valid) {
        type_ch = df->cells[mb_idx].type_ch;
        part_ch = df->cells[mb_idx].part_ch;
        any_mode = 1;
      } else if (is_intra_frame) {
        type_ch = 'I';
        any_mode = 1;
      }

      /* Count MV sub-blocks in this MB */
      int mv_head = mb_mv_head[mb_idx];

      /* Intra macroblocks */
      if (type_ch == 'i' || type_ch == 'I' || type_ch == 'P') {
        if (type_ch == 'i') {
          /* I_4x4 (or I_8x8 when part_ch == '=') */
          int sub = (part_ch == '=') ? 8 : 4;
          const char *imode = (sub == 8) ? "I_8x8" : "I_4x4";
          const char *tx = (sub == 8) ? "8x8" : "4x4";
          for (int sy = 0; sy < 16; sy += sub) {
            for (int sx = 0; sx < 16; sx += sub) {
              OutputBlock b;
              memset(&b, 0, sizeof(b));
              b.x = x0 + sx;
              b.y = y0 + sy;
              b.w = sub;
              b.h = sub;
              b.partition = "split";
              b.mode = "intra";
              b.intra_mode = imode;
              b.tx_size = tx;
              b.has_qp = has_q;
              b.qp = q;
              b.has_quant_delta = has_q && has_base_qp;
              b.quant_delta = q - base_qp;
              if (!emit_clipped_block(out, b, frame_w, frame_h)) goto fail;
            }
          }
        } else {
          OutputBlock b;
          memset(&b, 0, sizeof(b));
          b.x = x0;
          b.y = y0;
          b.w = 16;
          b.h = 16;
          b.partition = "none";
          b.mode = "intra";
          b.intra_mode = (type_ch == 'P') ? "I_PCM" : "I_16x16";
          b.tx_size = (type_ch == 'P') ? NULL : "4x4";
          b.has_qp = has_q;
          b.qp = q;
          b.has_quant_delta = has_q && has_base_qp;
          b.quant_delta = q - base_qp;
          if (!emit_clipped_block(out, b, frame_w, frame_h)) goto fail;
        }
        continue;
      }

      /* Inter / Skip / Direct macroblocks */
      int is_skip = (type_ch == 'S');
      if (mv_head != -1) {
        any_mode = 1;
        any_mv = 1;
        /* Collect bucket pointers in reverse so raster order is preserved */
        int stack[32];
        int sp = 0;
        for (int cur = mv_head; cur != -1 && sp < 32; cur = mv_next[cur]) {
          stack[sp++] = cur;
        }
        for (int k = sp - 1; k >= 0; k--) {
          const GroupedMvBlock *gb = &mv_blocks[stack[k]];
          OutputBlock b;
          memset(&b, 0, sizeof(b));
          b.x = gb->x;
          b.y = gb->y;
          b.w = gb->w;
          b.h = gb->h;
          b.partition = h264_partition_for_size(gb->w, gb->h);
          b.mode = is_skip ? "skip" : "inter";
          b.skip = is_skip;
          if (gb->has_l0 && gb->has_l1) {
            b.mv_count = 2;
            b.refs[0] = 0;
            b.mv_x[0] = gb->mv_x[0];
            b.mv_y[0] = gb->mv_y[0];
            b.refs[1] = 1;
            b.mv_x[1] = gb->mv_x[1];
            b.mv_y[1] = gb->mv_y[1];
            b.inter_mode = (type_ch == 'd' || type_ch == 'D') ? "DIRECT_BI" : "BI";
            b.compound_type = "BI";
          } else if (gb->has_l0) {
            b.mv_count = 1;
            b.refs[0] = 0;
            b.mv_x[0] = gb->mv_x[0];
            b.mv_y[0] = gb->mv_y[0];
            b.inter_mode = is_skip ? "SKIP_L0" : ((type_ch == 'd' || type_ch == 'D') ? "DIRECT_L0" : "L0");
          } else if (gb->has_l1) {
            b.mv_count = 1;
            b.refs[0] = 1;
            b.mv_x[0] = gb->mv_x[1];
            b.mv_y[0] = gb->mv_y[1];
            b.inter_mode = is_skip ? "SKIP_L1" : ((type_ch == 'd' || type_ch == 'D') ? "DIRECT_L1" : "L1");
          }
          b.has_qp = has_q;
          b.qp = q;
          b.has_quant_delta = has_q && has_base_qp;
          b.quant_delta = q - base_qp;
          if (!emit_clipped_block(out, b, frame_w, frame_h)) goto fail;
        }
        continue;
      }

      /* No MV side-data in this MB: partition by debug part_ch */
      int inferred_intra = (!df_matches && sd_mv != NULL && !is_intra_frame);
      if (inferred_intra) {
        any_mode = 1;
        OutputBlock b;
        memset(&b, 0, sizeof(b));
        b.x = x0; b.y = y0; b.w = 16; b.h = 16;
        b.partition = "none"; b.mode = "intra"; b.skip = 0; b.intra_mode = "INTRA";
        b.has_qp = has_q; b.qp = q; b.has_quant_delta = has_q && has_base_qp; b.quant_delta = q - base_qp;
        if (!emit_clipped_block(out, b, frame_w, frame_h)) goto fail;
        continue;
      }
      const char *mode_str = is_skip ? "skip" : ((type_ch == '?' && !is_intra_frame) ? "unknown" : "inter");
      const char *inter_lbl = NULL;
      if (type_ch == 'S') inter_lbl = "SKIP";
      else if (type_ch == 'd') inter_lbl = "B_DIRECT_16x16";
      else if (type_ch == 'D') inter_lbl = "B_DIRECT_8x8";
      else if (type_ch == '>') inter_lbl = "L0";
      else if (type_ch == '<') inter_lbl = "L1";
      else if (type_ch == 'X') inter_lbl = "BI";

      if (part_ch == '-') {
        for (int sy = 0; sy < 16; sy += 8) {
          OutputBlock b;
          memset(&b, 0, sizeof(b));
          b.x = x0; b.y = y0 + sy; b.w = 16; b.h = 8;
          b.partition = "horz"; b.mode = mode_str; b.skip = is_skip; b.inter_mode = inter_lbl;
          b.has_qp = has_q; b.qp = q; b.has_quant_delta = has_q && has_base_qp; b.quant_delta = q - base_qp;
          if (!emit_clipped_block(out, b, frame_w, frame_h)) goto fail;
        }
      } else if (part_ch == '|') {
        for (int sx = 0; sx < 16; sx += 8) {
          OutputBlock b;
          memset(&b, 0, sizeof(b));
          b.x = x0 + sx; b.y = y0; b.w = 8; b.h = 16;
          b.partition = "vert"; b.mode = mode_str; b.skip = is_skip; b.inter_mode = inter_lbl;
          b.has_qp = has_q; b.qp = q; b.has_quant_delta = has_q && has_base_qp; b.quant_delta = q - base_qp;
          if (!emit_clipped_block(out, b, frame_w, frame_h)) goto fail;
        }
      } else if (part_ch == '+') {
        for (int sy = 0; sy < 16; sy += 8) {
          for (int sx = 0; sx < 16; sx += 8) {
            OutputBlock b;
            memset(&b, 0, sizeof(b));
            b.x = x0 + sx; b.y = y0 + sy; b.w = 8; b.h = 8;
            b.partition = "split"; b.mode = mode_str; b.skip = is_skip; b.inter_mode = inter_lbl;
            b.has_qp = has_q; b.qp = q; b.has_quant_delta = has_q && has_base_qp; b.quant_delta = q - base_qp;
            if (!emit_clipped_block(out, b, frame_w, frame_h)) goto fail;
          }
        }
      } else {
        OutputBlock b;
        memset(&b, 0, sizeof(b));
        b.x = x0; b.y = y0; b.w = 16; b.h = 16;
        b.partition = "none"; b.mode = mode_str; b.skip = is_skip; b.inter_mode = inter_lbl;
        b.has_qp = has_q; b.qp = q; b.has_quant_delta = has_q && has_base_qp; b.quant_delta = q - base_qp;
        if (!emit_clipped_block(out, b, frame_w, frame_h)) goto fail;
      }
    }
  }

  *out_base_qp = base_qp;
  *out_has_base_qp = has_base_qp;
  *out_has_mv = any_mv;
  *out_has_mode = any_mode;
  *out_has_qp = any_qp;

  free(mb_qp);
  free(mb_qp_valid);
  free(mb_mv_head);
  free(mv_blocks);
  free(mv_next);
  return 1;

fail:
  free(mb_qp);
  free(mb_qp_valid);
  free(mb_mv_head);
  free(mv_blocks);
  free(mv_next);
  return 0;
}

static int build_vp9_blocks(
    const AVFrame *frame,
    OutputBlockList *out,
    int *out_base_qp,
    int *out_has_base_qp,
    int *out_has_mv,
    int *out_has_mode,
    int *out_has_qp
) {
  int frame_w = frame->width;
  int frame_h = frame->height;
#ifdef AV_FRAME_FLAG_KEY
  int is_intra = (frame->pict_type == AV_PICTURE_TYPE_I || (frame->flags & AV_FRAME_FLAG_KEY) != 0);
#else
  int is_intra = (frame->pict_type == AV_PICTURE_TYPE_I);
#endif

  const AVFrameSideData *sd_enc = av_frame_get_side_data(frame, AV_FRAME_DATA_VIDEO_ENC_PARAMS);
  if (!sd_enc || sd_enc->size < sizeof(AVVideoEncParams)) {
    return 0;
  }

  const AVVideoEncParams *par = (const AVVideoEncParams *)sd_enc->data;
  int base_qp = par->qp;
  *out_base_qp = base_qp;
  *out_has_base_qp = 1;
  *out_has_mv = 0;
  *out_has_mode = is_intra ? 1 : 0;
  *out_has_qp = 1;

  for (unsigned int i = 0; i < par->nb_blocks; i++) {
    const AVVideoBlockParams *bp = av_video_enc_params_block((AVVideoEncParams *)par, i);
    int q = base_qp + bp->delta_qp;
    if (q < 0) q = 0;
    if (q > 255) q = 255;

    OutputBlock b;
    memset(&b, 0, sizeof(b));
    b.x = bp->src_x;
    b.y = bp->src_y;
    b.w = bp->w;
    b.h = bp->h;
    b.partition = vp9_partition_for_size(bp->w, bp->h);
    b.mode = is_intra ? "intra" : "unknown";
    b.intra_mode = is_intra ? "INTRA" : NULL;
    b.has_qp = 1;
    b.qp = q;
    b.has_quant_delta = 1;
    b.quant_delta = bp->delta_qp;
    if (!emit_clipped_block(out, b, frame_w, frame_h)) return 0;
  }
  return 1;
}

static const char *pict_type_name(enum AVPictureType t) {
  switch (t) {
    case AV_PICTURE_TYPE_I: return "I";
    case AV_PICTURE_TYPE_P: return "P";
    case AV_PICTURE_TYPE_B: return "B";
    case AV_PICTURE_TYPE_S: return "S";
    case AV_PICTURE_TYPE_SI: return "SI";
    case AV_PICTURE_TYPE_SP: return "SP";
    default: return "UNKNOWN";
  }
}

static void print_json(
    const char *codec_name,
    int frame_index,
    const AVFrame *frame,
    int base_qp,
    int has_base_qp,
    int qp_max,
    int has_mv,
    int has_mode,
    int has_qp,
    const OutputBlockList *list
) {
  printf("{\"codec\":\"%s\",\"producer\":\"ova-ff-block-inspector\",\"frameIndex\":%d,",
         codec_name, frame_index);
  printf("\"width\":%d,\"height\":%d,\"frameType\":\"%s\",\"qpMax\":%d,",
         frame->width, frame->height, pict_type_name(frame->pict_type), qp_max);
  if (has_base_qp) printf("\"baseQp\":%d,", base_qp);
  else printf("\"baseQp\":null,");

  printf("\"features\":[\"partition\"");
  if (has_mode) printf(",\"mode\"");
  if (has_mv) printf(",\"motion-vector\"");
  if (has_qp) printf(",\"qindex\"");
  printf("],\"blocks\":[");

  for (int i = 0; i < list->count; i++) {
    const OutputBlock *b = &list->items[i];
    if (i > 0) putchar(',');
    printf("{\"blockId\":%d,\"plane\":0,\"x\":%d,\"y\":%d,\"width\":%d,\"height\":%d,\"partition\":\"%s\",\"mode\":\"%s\",\"skip\":%s",
           i, b->x, b->y, b->w, b->h, b->partition, b->mode, b->skip ? "true" : "false");
    if (b->intra_mode) printf(",\"intraMode\":\"%s\"", b->intra_mode);
    if (b->inter_mode) printf(",\"interMode\":\"%s\"", b->inter_mode);
    if (b->tx_size) printf(",\"txSize\":\"%s\"", b->tx_size);
    if (b->compound_type) printf(",\"compoundType\":\"%s\"", b->compound_type);
    if (b->has_qp) printf(",\"qindex\":%d", b->qp);
    if (b->has_quant_delta) printf(",\"quantDelta\":%d", b->quant_delta);
    if (b->mv_count > 0) {
      printf(",\"refs\":[%d", b->refs[0]);
      if (b->mv_count > 1) printf(",%d", b->refs[1]);
      printf("],\"mv\":[{\"x\":%d,\"y\":%d,\"precision\":\"1/4 pel\"}", b->mv_x[0], b->mv_y[0]);
      if (b->mv_count > 1) {
        printf(",{\"x\":%d,\"y\":%d,\"precision\":\"1/4 pel\"}", b->mv_x[1], b->mv_y[1]);
      }
      putchar(']');
    } else {
      printf(",\"refs\":[],\"mv\":[]");
    }
    putchar('}');
  }
  printf("]}\n");
}

static int select_video_stream(AVFormatContext *fmt, const char *preferred_codec) {
  int best_supported = -1;
  int first_video = -1;
  for (unsigned int i = 0; i < fmt->nb_streams; i++) {
    AVStream *st = fmt->streams[i];
    if (st->codecpar->codec_type != AVMEDIA_TYPE_VIDEO) continue;
    if (st->disposition & AV_DISPOSITION_ATTACHED_PIC) continue;
    if (first_video < 0) first_video = (int)i;
    enum AVCodecID id = st->codecpar->codec_id;
    if (preferred_codec && strcmp(preferred_codec, "h264") == 0 && id == AV_CODEC_ID_H264) {
      return (int)i;
    }
    if (preferred_codec && strcmp(preferred_codec, "vp9") == 0 && id == AV_CODEC_ID_VP9) {
      return (int)i;
    }
    if (best_supported < 0 && (id == AV_CODEC_ID_H264 || id == AV_CODEC_ID_VP9)) {
      best_supported = (int)i;
    }
  }
  if (best_supported >= 0) return best_supported;
  return first_video;
}

int main(int argc, char **argv) {
  if (argc < 3) {
    fprintf(stderr, "Usage: %s <input_path> <frame_index> [--codec h264|vp9|auto]\n", argv[0]);
    return 2;
  }

  const char *input_path = argv[1];
  char *endp = NULL;
  long target_frame_l = strtol(argv[2], &endp, 10);
  if (!endp || *endp != '\0' || target_frame_l < 0 || target_frame_l > 10000000L) {
    fprintf(stderr, "Invalid frame index: %s\n", argv[2]);
    return 2;
  }
  int target_frame = (int)target_frame_l;

  const char *preferred_codec = "auto";
  for (int i = 3; i < argc; i++) {
    if (strcmp(argv[i], "--codec") == 0 && i + 1 < argc) {
      preferred_codec = argv[++i];
    }
  }

  av_log_set_level(AV_LOG_QUIET);

  AVFormatContext *fmt = NULL;
  if (avformat_open_input(&fmt, input_path, NULL, NULL) < 0) {
    fprintf(stderr, "Failed to open input: %s\n", input_path);
    return 1;
  }
  if (avformat_find_stream_info(fmt, NULL) < 0) {
    fprintf(stderr, "Failed to find stream info\n");
    avformat_close_input(&fmt);
    return 1;
  }

  int stream_index = select_video_stream(fmt, preferred_codec);
  if (stream_index < 0) {
    fprintf(stderr, "No suitable video stream found\n");
    avformat_close_input(&fmt);
    return 1;
  }

  AVStream *st = fmt->streams[stream_index];
  enum AVCodecID codec_id = st->codecpar->codec_id;
  if (codec_id != AV_CODEC_ID_H264 && codec_id != AV_CODEC_ID_VP9) {
    fprintf(stderr, "Unsupported codec id %d (expected h264 or vp9)\n", (int)codec_id);
    avformat_close_input(&fmt);
    return 3;
  }

  const AVCodec *codec = avcodec_find_decoder(codec_id);
  if (!codec) {
    fprintf(stderr, "Decoder not found for codec id %d\n", (int)codec_id);
    avformat_close_input(&fmt);
    return 1;
  }

  AVCodecContext *dec_ctx = avcodec_alloc_context3(codec);
  if (!dec_ctx) {
    avformat_close_input(&fmt);
    return 1;
  }
  if (avcodec_parameters_to_context(dec_ctx, st->codecpar) < 0) {
    avcodec_free_context(&dec_ctx);
    avformat_close_input(&fmt);
    return 1;
  }

  dec_ctx->thread_count = 1;
#ifdef AV_CODEC_FLAG2_EXPORT_MVS
  dec_ctx->flags2 |= AV_CODEC_FLAG2_EXPORT_MVS;
#endif
#ifdef AV_CODEC_EXPORT_DATA_MVS
  dec_ctx->export_side_data |= AV_CODEC_EXPORT_DATA_MVS;
#endif
#ifdef AV_CODEC_EXPORT_DATA_VIDEO_ENC_PARAMS
  dec_ctx->export_side_data |= AV_CODEC_EXPORT_DATA_VIDEO_ENC_PARAMS;
#endif

  if (codec_id == AV_CODEC_ID_H264) {
    dec_ctx->debug = FF_DEBUG_MB_TYPE | FF_DEBUG_QP;
    memset(&g_log_state, 0, sizeof(g_log_state));
    g_log_state.target_ctx = dec_ctx;
    g_log_state.active = 1;
    av_log_set_level(AV_LOG_DEBUG);
    av_log_set_callback(capture_av_log_callback);
  }

  if (avcodec_open2(dec_ctx, codec, NULL) < 0) {
    fprintf(stderr, "Failed to open decoder\n");
    avcodec_free_context(&dec_ctx);
    avformat_close_input(&fmt);
    return 1;
  }

  AVPacket *pkt = av_packet_alloc();
  AVFrame *frame = av_frame_alloc();
  if (!pkt || !frame) {
    av_packet_free(&pkt);
    av_frame_free(&frame);
    avcodec_free_context(&dec_ctx);
    avformat_close_input(&fmt);
    return 1;
  }

  int decoded_index = 0;
  int found = 0;

  while (!found) {
    int read_rc = av_read_frame(fmt, pkt);
    if (read_rc >= 0) {
      if (pkt->stream_index != stream_index) {
        av_packet_unref(pkt);
        continue;
      }
      int send_rc = avcodec_send_packet(dec_ctx, pkt);
      av_packet_unref(pkt);
      if (send_rc < 0 && send_rc != AVERROR(EAGAIN) && send_rc != AVERROR_INVALIDDATA) {
        break;
      }
    } else {
      avcodec_send_packet(dec_ctx, NULL);
    }

    while (1) {
      int recv_rc = avcodec_receive_frame(dec_ctx, frame);
      if (recv_rc == AVERROR(EAGAIN) || recv_rc == AVERROR_EOF) {
        break;
      }
      if (recv_rc < 0) {
        goto done_decode;
      }
      if (decoded_index == target_frame) {
        found = 1;
        break;
      }
      decoded_index++;
      av_frame_unref(frame);
    }

    if (read_rc < 0) break;
  }

done_decode:
  g_log_state.active = 0;
  av_log_set_callback(av_log_default_callback);
  av_log_set_level(AV_LOG_QUIET);

  int exit_code = 0;
  if (!found) {
    fprintf(stderr, "Frame %d not found (decoded %d frames)\n", target_frame, decoded_index);
    exit_code = 4;
  } else {
    OutputBlockList blocks = {0};
    int base_qp = 0, has_base_qp = 0, has_mv = 0, has_mode = 0, has_qp = 0;
    int ok = 0;

    if (codec_id == AV_CODEC_ID_H264) {
      /*
       * ff_print_debug_info2 logs into g_log_state.current right inside
       * avcodec_receive_frame() for the returned display frame.
       */
      const DebugFrame *df = (g_log_state.current.row_count > 0)
        ? &g_log_state.current
        : (g_log_state.has_last_completed ? &g_log_state.last_completed : NULL);
      ok = build_h264_blocks(frame, df, &blocks, &base_qp, &has_base_qp, &has_mv, &has_mode, &has_qp);
      if (ok) {
        print_json("h264", target_frame, frame, base_qp, has_base_qp, 51, has_mv, has_mode, has_qp, &blocks);
      }
    } else if (codec_id == AV_CODEC_ID_VP9) {
      ok = build_vp9_blocks(frame, &blocks, &base_qp, &has_base_qp, &has_mv, &has_mode, &has_qp);
      if (ok) {
        print_json("vp9", target_frame, frame, base_qp, has_base_qp, 255, has_mv, has_mode, has_qp, &blocks);
      }
    }

    if (!ok) {
      fprintf(stderr, "Failed to extract blocks for frame %d\n", target_frame);
      exit_code = 5;
    }
    free(blocks.items);
  }

  debug_frame_free(&g_log_state.current);
  debug_frame_free(&g_log_state.last_completed);
  av_frame_free(&frame);
  av_packet_free(&pkt);
  avcodec_free_context(&dec_ctx);
  avformat_close_input(&fmt);
  return exit_code;
}
