/*
 * OpenVideoAnalyzer HEVC / H.265 Block Inspector (libde265)
 *
 * Decodes an HEVC Annex-B elementary stream to displayed frame `frame_index`
 * using libde265 and exports real decoded CU/PU partitions (64x64..4x4,
 * including AMP 2NxnU/2NxnD/nLx2N/nRx2N), prediction modes (Intra/Inter/Skip),
 * all 35 Intra angular directions, quarter-pel L0/L1 motion vectors + refIdx,
 * per-CU QP_Y, and non-zero transform block flags as JSON on stdout.
 *
 * Usage:
 *   ova_hevc_inspector <annexb_hevc_path> <frame_index>
 */

#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <cstdint>
#include <string>
#include <vector>
#include <algorithm>

#include "libde265/de265.h"
#include "libde265/image.h"
#include "libde265/sps.h"
#include "libde265/slice.h"
#include "libde265/motion.h"
#include "libde265/intrapred.h"

struct HevcBlock {
  int x;
  int y;
  int w;
  int h;
  const char *partition;
  const char *mode;
  bool skip;
  std::string intra_mode;
  std::string inter_mode;
  std::string tx_size;
  const char *compound_type;
  int qp;
  int quant_delta;
  bool has_quant_delta;
  int mv_count;
  int refs[2];
  int mv_x[2];
  int mv_y[2];
  int coeff_nz;
};

static const char *map_part_mode(enum PartMode pm) {
  switch (pm) {
    case PART_2Nx2N: return "none";
    case PART_2NxN:  return "horz";
    case PART_Nx2N:  return "vert";
    case PART_NxN:   return "split";
    case PART_2NxnU: return "horz_a";
    case PART_2NxnD: return "horz_b";
    case PART_nLx2N: return "vert_a";
    case PART_nRx2N: return "vert_b";
    default:         return "unknown";
  }
}

static std::string map_intra_mode(int mode) {
  if (mode == 0) return "Planar";
  if (mode == 1) return "DC";
  if (mode == 10) return "Horizontal (10)";
  if (mode == 26) return "Vertical (26)";
  if (mode >= 2 && mode <= 34) {
    return "Angular_" + std::to_string(mode);
  }
  return "Intra_" + std::to_string(mode);
}

static int min_tu_size_in_block(const de265_image *img, int x0, int y0, int log2CbSize, int trafoDepth) {
  if (trafoDepth < 4 && (log2CbSize - trafoDepth) > 2 && img->get_split_transform_flag(x0, y0, trafoDepth)) {
    return min_tu_size_in_block(img, x0, y0, log2CbSize, trafoDepth + 1);
  }
  return 1 << std::max(2, log2CbSize - trafoDepth);
}

static void emit_pu(
    const de265_image *img,
    std::vector<HevcBlock> &blocks,
    int x0, int y0, int w, int h,
    int frame_w, int frame_h,
    int cu_x, int cu_y, int log2CbSize,
    enum PartMode partMode,
    int base_qp, bool has_base_qp,
    bool &any_mv
) {
  if (x0 >= frame_w || y0 >= frame_h) return;
  int cw = std::min(w, frame_w - x0);
  int ch = std::min(h, frame_h - y0);
  if (cw <= 0 || ch <= 0) return;

  enum PredMode pred = img->get_pred_mode(cu_x, cu_y);
  int qp = img->get_QPY(cu_x, cu_y);
  if (qp < 0) qp = 0;
  if (qp > 51) qp = 51;

  HevcBlock b{};
  b.x = x0;
  b.y = y0;
  b.w = cw;
  b.h = ch;
  b.partition = map_part_mode(partMode);
  b.compound_type = nullptr;
  b.qp = qp;
  b.has_quant_delta = has_base_qp;
  b.quant_delta = has_base_qp ? (qp - base_qp) : 0;
  b.mv_count = 0;
  b.coeff_nz = img->get_nonzero_coefficient(x0, y0) ? 1 : 0;

  int tu_sz = min_tu_size_in_block(img, cu_x, cu_y, log2CbSize, 0);
  b.tx_size = std::to_string(tu_sz) + "x" + std::to_string(tu_sz);

  if (pred == MODE_INTRA) {
    b.mode = "intra";
    b.skip = false;
    if (img->get_pcm_flag(cu_x, cu_y)) {
      b.intra_mode = "I_PCM";
    } else {
      b.intra_mode = map_intra_mode(static_cast<int>(img->get_IntraPredMode(x0, y0)));
    }
  } else {
    b.skip = (pred == MODE_SKIP);
    b.mode = b.skip ? "skip" : "inter";
    const PBMotion &mvi = img->get_mv_info(x0, y0);
    if (mvi.predFlag[0] && mvi.predFlag[1]) {
      b.mv_count = 2;
      b.refs[0] = std::max(0, std::min(7, static_cast<int>(mvi.refIdx[0])));
      b.mv_x[0] = static_cast<int>(mvi.mv[0].x);
      b.mv_y[0] = static_cast<int>(mvi.mv[0].y);
      b.refs[1] = std::max(0, std::min(7, static_cast<int>(mvi.refIdx[1])));
      b.mv_x[1] = static_cast<int>(mvi.mv[1].x);
      b.mv_y[1] = static_cast<int>(mvi.mv[1].y);
      b.inter_mode = b.skip ? "SKIP_BI" : "BI";
      b.compound_type = "BI";
      any_mv = true;
    } else if (mvi.predFlag[0]) {
      b.mv_count = 1;
      b.refs[0] = std::max(0, std::min(7, static_cast<int>(mvi.refIdx[0])));
      b.mv_x[0] = static_cast<int>(mvi.mv[0].x);
      b.mv_y[0] = static_cast<int>(mvi.mv[0].y);
      b.inter_mode = b.skip ? "SKIP_L0" : "L0";
      any_mv = true;
    } else if (mvi.predFlag[1]) {
      b.mv_count = 1;
      b.refs[0] = std::max(0, std::min(7, static_cast<int>(mvi.refIdx[1])));
      b.mv_x[0] = static_cast<int>(mvi.mv[1].x);
      b.mv_y[0] = static_cast<int>(mvi.mv[1].y);
      b.inter_mode = b.skip ? "SKIP_L1" : "L1";
      any_mv = true;
    } else {
      b.inter_mode = b.skip ? "SKIP" : "INTER";
    }
  }

  blocks.push_back(std::move(b));
}

static const char *slice_type_label(const de265_image *img) {
  const slice_segment_header *sh = img->get_SliceHeaderCtb(0, 0);
  if (!sh) return "UNKNOWN";
  switch (sh->slice_type) {
    case SLICE_TYPE_I: return "I";
    case SLICE_TYPE_P: return "P";
    case SLICE_TYPE_B: return "B";
    default: return "UNKNOWN";
  }
}

static void export_image_json(const de265_image *img, int frame_index) {
  const seq_parameter_set &sps = img->get_sps();
  int frame_w = img->get_width();
  int frame_h = img->get_height();
  int minCbSize = sps.MinCbSizeY;

  const slice_segment_header *sh0 = img->get_SliceHeaderCtb(0, 0);
  bool has_base_qp = (sh0 != nullptr);
  int base_qp = has_base_qp ? sh0->SliceQPY : 0;

  std::vector<HevcBlock> blocks;
  blocks.reserve(4096);
  bool any_mv = false;

  for (int y0 = 0; y0 < sps.PicHeightInMinCbsY; y0++) {
    for (int x0 = 0; x0 < sps.PicWidthInMinCbsY; x0++) {
      int log2CbSize = img->get_log2CbSize_cbUnits(x0, y0);
      if (log2CbSize <= 0) continue;

      int xb = x0 * minCbSize;
      int yb = y0 * minCbSize;
      int cbSize = 1 << log2CbSize;
      int half = cbSize >> 1;
      int qtr = cbSize >> 2;
      enum PartMode partMode = img->get_PartMode(xb, yb);

      switch (partMode) {
        case PART_2Nx2N:
          emit_pu(img, blocks, xb, yb, cbSize, cbSize, frame_w, frame_h, xb, yb, log2CbSize, partMode, base_qp, has_base_qp, any_mv);
          break;
        case PART_NxN:
          emit_pu(img, blocks, xb, yb, half, half, frame_w, frame_h, xb, yb, log2CbSize, partMode, base_qp, has_base_qp, any_mv);
          emit_pu(img, blocks, xb + half, yb, half, half, frame_w, frame_h, xb, yb, log2CbSize, partMode, base_qp, has_base_qp, any_mv);
          emit_pu(img, blocks, xb, yb + half, half, half, frame_w, frame_h, xb, yb, log2CbSize, partMode, base_qp, has_base_qp, any_mv);
          emit_pu(img, blocks, xb + half, yb + half, half, half, frame_w, frame_h, xb, yb, log2CbSize, partMode, base_qp, has_base_qp, any_mv);
          break;
        case PART_2NxN:
          emit_pu(img, blocks, xb, yb, cbSize, half, frame_w, frame_h, xb, yb, log2CbSize, partMode, base_qp, has_base_qp, any_mv);
          emit_pu(img, blocks, xb, yb + half, cbSize, half, frame_w, frame_h, xb, yb, log2CbSize, partMode, base_qp, has_base_qp, any_mv);
          break;
        case PART_Nx2N:
          emit_pu(img, blocks, xb, yb, half, cbSize, frame_w, frame_h, xb, yb, log2CbSize, partMode, base_qp, has_base_qp, any_mv);
          emit_pu(img, blocks, xb + half, yb, half, cbSize, frame_w, frame_h, xb, yb, log2CbSize, partMode, base_qp, has_base_qp, any_mv);
          break;
        case PART_2NxnU:
          emit_pu(img, blocks, xb, yb, cbSize, qtr, frame_w, frame_h, xb, yb, log2CbSize, partMode, base_qp, has_base_qp, any_mv);
          emit_pu(img, blocks, xb, yb + qtr, cbSize, cbSize - qtr, frame_w, frame_h, xb, yb, log2CbSize, partMode, base_qp, has_base_qp, any_mv);
          break;
        case PART_2NxnD:
          emit_pu(img, blocks, xb, yb, cbSize, cbSize - qtr, frame_w, frame_h, xb, yb, log2CbSize, partMode, base_qp, has_base_qp, any_mv);
          emit_pu(img, blocks, xb, yb + cbSize - qtr, cbSize, qtr, frame_w, frame_h, xb, yb, log2CbSize, partMode, base_qp, has_base_qp, any_mv);
          break;
        case PART_nLx2N:
          emit_pu(img, blocks, xb, yb, qtr, cbSize, frame_w, frame_h, xb, yb, log2CbSize, partMode, base_qp, has_base_qp, any_mv);
          emit_pu(img, blocks, xb + qtr, yb, cbSize - qtr, cbSize, frame_w, frame_h, xb, yb, log2CbSize, partMode, base_qp, has_base_qp, any_mv);
          break;
        case PART_nRx2N:
          emit_pu(img, blocks, xb, yb, cbSize - qtr, cbSize, frame_w, frame_h, xb, yb, log2CbSize, partMode, base_qp, has_base_qp, any_mv);
          emit_pu(img, blocks, xb + cbSize - qtr, yb, qtr, cbSize, frame_w, frame_h, xb, yb, log2CbSize, partMode, base_qp, has_base_qp, any_mv);
          break;
        default:
          emit_pu(img, blocks, xb, yb, cbSize, cbSize, frame_w, frame_h, xb, yb, log2CbSize, PART_2Nx2N, base_qp, has_base_qp, any_mv);
          break;
      }
    }
  }

  std::printf("{\"codec\":\"hevc\",\"producer\":\"ova-hevc-libde265\",\"frameIndex\":%d,", frame_index);
  std::printf("\"width\":%d,\"height\":%d,\"frameType\":\"%s\",\"qpMax\":51,",
              frame_w, frame_h, slice_type_label(img));
  if (has_base_qp) std::printf("\"baseQp\":%d,", base_qp);
  else std::printf("\"baseQp\":null,");

  std::printf("\"features\":[\"partition\",\"mode\",\"qindex\"");
  if (any_mv) std::printf(",\"motion-vector\"");
  std::printf("],\"blocks\":[");

  for (size_t i = 0; i < blocks.size(); i++) {
    const HevcBlock &b = blocks[i];
    if (i > 0) std::putchar(',');
    std::printf("{\"blockId\":%zu,\"plane\":0,\"x\":%d,\"y\":%d,\"width\":%d,\"height\":%d,\"partition\":\"%s\",\"mode\":\"%s\",\"skip\":%s",
                i, b.x, b.y, b.w, b.h, b.partition, b.mode, b.skip ? "true" : "false");
    if (!b.intra_mode.empty()) std::printf(",\"intraMode\":\"%s\"", b.intra_mode.c_str());
    if (!b.inter_mode.empty()) std::printf(",\"interMode\":\"%s\"", b.inter_mode.c_str());
    if (!b.tx_size.empty()) std::printf(",\"txSize\":\"%s\"", b.tx_size.c_str());
    if (b.compound_type) std::printf(",\"compoundType\":\"%s\"", b.compound_type);
    std::printf(",\"qindex\":%d", b.qp);
    if (b.has_quant_delta) std::printf(",\"quantDelta\":%d", b.quant_delta);
    if (b.mv_count > 0) {
      std::printf(",\"refs\":[%d", b.refs[0]);
      if (b.mv_count > 1) std::printf(",%d", b.refs[1]);
      std::printf("],\"mv\":[{\"x\":%d,\"y\":%d,\"precision\":\"1/4 pel\"}", b.mv_x[0], b.mv_y[0]);
      if (b.mv_count > 1) {
        std::printf(",{\"x\":%d,\"y\":%d,\"precision\":\"1/4 pel\"}", b.mv_x[1], b.mv_y[1]);
      }
      std::putchar(']');
    } else {
      std::printf(",\"refs\":[],\"mv\":[]");
    }
    std::putchar('}');
  }
  std::printf("]}\n");
}

int main(int argc, char **argv) {
  if (argc < 3) {
    std::fprintf(stderr, "Usage: %s <annexb_hevc_path> <frame_index>\n", argv[0]);
    return 2;
  }

  const char *input_path = argv[1];
  char *endp = nullptr;
  long target_l = std::strtol(argv[2], &endp, 10);
  if (!endp || *endp != '\0' || target_l < 0 || target_l > 10000000L) {
    std::fprintf(stderr, "Invalid frame index: %s\n", argv[2]);
    return 2;
  }
  int target_frame = static_cast<int>(target_l);

  FILE *fh = std::fopen(input_path, "rb");
  if (!fh) {
    std::fprintf(stderr, "Failed to open HEVC bitstream: %s\n", input_path);
    return 1;
  }

  de265_decoder_context *ctx = de265_new_decoder();
  if (!ctx) {
    std::fclose(fh);
    return 1;
  }
  de265_set_verbosity(0);
  de265_set_parameter_bool(ctx, DE265_DECODER_PARAM_BOOL_SEI_CHECK_HASH, 0);
  de265_set_parameter_bool(ctx, DE265_DECODER_PARAM_SUPPRESS_FAULTY_PICTURES, 0);

  uint8_t buf[65536];
  int decoded_index = 0;
  bool found = false;
  bool eof = false;

  while (!found) {
    if (!eof) {
      size_t n = std::fread(buf, 1, sizeof(buf), fh);
      if (n > 0) {
        de265_error push_err = de265_push_data(ctx, buf, static_cast<int>(n), 0, nullptr);
        if (!de265_isOK(push_err)) {
          std::fprintf(stderr, "libde265 push error: %s\n", de265_get_error_text(push_err));
          break;
        }
      }
      if (n < sizeof(buf)) {
        eof = true;
        de265_flush_data(ctx);
      }
    }

    int more = 1;
    while (more && !found) {
      de265_error err = de265_decode(ctx, &more);
      if (err == DE265_ERROR_WAITING_FOR_INPUT_DATA) {
        break;
      }
      if (!de265_isOK(err)) {
        if (eof) break;
      }

      while (const de265_image *img = de265_get_next_picture(ctx)) {
        if (decoded_index == target_frame) {
          export_image_json(img, target_frame);
          found = true;
          break;
        }
        decoded_index++;
      }
    }

    if (eof && !more) break;
  }

  de265_free_decoder(ctx);
  std::fclose(fh);

  if (!found) {
    std::fprintf(stderr, "HEVC frame %d not found (decoded %d frames)\n", target_frame, decoded_index);
    return 4;
  }
  return 0;
}
