/*
 * OpenVideoAnalyzer H.264 / AVC Block Inspector (OpenH264)
 *
 * Decodes an Annex-B H.264 elementary stream via statically linked Cisco OpenH264
 * and exports real bitstream coding decisions for a single displayed frame:
 *   - Macroblock partitions: 16x16, 16x8, 8x16, 8x8, 8x4, 4x8, 4x4
 *   - Intra macroblocks: I_4x4 (16x 4x4), I_8x8 (4x 8x8), I_16x16 (1x 16x16), I_PCM
 *   - Exact H.264 intra prediction directions (9 modes for I_4x4/I_8x8, 4 for I_16x16)
 *   - Inter/Skip/Direct modes: P_SKIP, B_SKIP, B_DIRECT, L0, L1, BI
 *   - Exact quarter-pel L0/L1 motion vectors and reference indices per sub-block
 *   - Exact per-MB decoded luma QP (0..51) and 4x4/8x8 transform size flag
 *
 * Usage:
 *   ova_h264_inspector <input.h264> <frame_index>
 */

#include <algorithm>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <memory>
#include <string>
#include <unordered_map>
#include <vector>

#include "codec_api.h"
#include "codec_app_def.h"
#include "codec_def.h"
#include "decoder_context.h"
#include "dec_frame.h"
#include "wels_common_basis.h"
#include "wels_common_defs.h"

/* Access CWelsDecoder internal single-threaded PWelsDecoderContext without modifying OpenH264 sources. */
#define private public
#define protected public
#include "welsDecoderExt.h"
#undef private
#undef protected

using namespace WelsDec;

struct H264Block {
  int x = 0;
  int y = 0;
  int w = 0;
  int h = 0;
  const char *partition = "none";
  const char *mode = "unknown";
  std::string intra_mode;
  std::string inter_mode;
  const char *tx_size = nullptr;
  const char *compound_type = nullptr;
  bool skip = false;
  bool has_qp = false;
  int qp = 0;
  bool has_quant_delta = false;
  int quant_delta = 0;
  int mv_count = 0;
  int refs[2] = {0, 0};
  int mv_x[2] = {0, 0};
  int mv_y[2] = {0, 0};
};

struct CapturedFrame {
  int width = 0;
  int height = 0;
  const char *frame_type = "UNKNOWN";
  bool has_base_qp = false;
  int base_qp = 0;
  bool any_mv = false;
  std::vector<H264Block> blocks;
};

static const char *i4_mode_name(int mode, bool is_8x8) {
  static const char *k4[9] = {
    "I4x4_VERT", "I4x4_HORZ", "I4x4_DC",
    "I4x4_DDL", "I4x4_DDR", "I4x4_VR",
    "I4x4_HD", "I4x4_VL", "I4x4_HU"
  };
  static const char *k8[9] = {
    "I8x8_VERT", "I8x8_HORZ", "I8x8_DC",
    "I8x8_DDL", "I8x8_DDR", "I8x8_VR",
    "I8x8_HD", "I8x8_VL", "I8x8_HU"
  };
  if (mode >= 0 && mode < 9) return is_8x8 ? k8[mode] : k4[mode];
  return is_8x8 ? "I_8x8" : "I_4x4";
}

static const char *i16_mode_name(int mode) {
  switch (mode) {
    case 0: return "I16x16_VERT";
    case 1: return "I16x16_HORZ";
    case 2: return "I16x16_DC";
    case 3: return "I16x16_PLANE";
    default: return "I_16x16";
  }
}

static const char *partition_name(int w, int h) {
  if (w == 16 && h == 16) return "none";
  if (w == 16 && h == 8) return "horz";
  if (w == 8 && h == 16) return "vert";
  return "split";
}

static void push_clipped(std::vector<H264Block> &out, H264Block b, int frame_w, int frame_h) {
  if (b.x < 0) { b.w += b.x; b.x = 0; }
  if (b.y < 0) { b.h += b.y; b.y = 0; }
  if (b.x >= frame_w || b.y >= frame_h) return;
  if (b.x + b.w > frame_w) b.w = frame_w - b.x;
  if (b.y + b.h > frame_h) b.h = frame_h - b.y;
  if (b.w <= 0 || b.h <= 0) return;
  out.push_back(std::move(b));
}

static void fill_inter_mvs(
    H264Block &b,
    PPicture pDec,
    int mb_xy,
    int idx4,
    bool is_skip,
    bool is_direct,
    bool &any_mv
) {
  int ref0 = (pDec && pDec->pRefIndex[LIST_0]) ? static_cast<int>(pDec->pRefIndex[LIST_0][mb_xy][idx4]) : -1;
  int ref1 = (pDec && pDec->pRefIndex[LIST_1]) ? static_cast<int>(pDec->pRefIndex[LIST_1][mb_xy][idx4]) : -1;
  bool has0 = (ref0 >= 0 && pDec->pMv[LIST_0] != nullptr);
  bool has1 = (ref1 >= 0 && pDec->pMv[LIST_1] != nullptr);

  if (has0 && has1) {
    b.mv_count = 2;
    b.refs[0] = std::max(0, std::min(7, ref0));
    b.mv_x[0] = static_cast<int>(pDec->pMv[LIST_0][mb_xy][idx4][0]);
    b.mv_y[0] = static_cast<int>(pDec->pMv[LIST_0][mb_xy][idx4][1]);
    b.refs[1] = std::max(0, std::min(7, ref1));
    b.mv_x[1] = static_cast<int>(pDec->pMv[LIST_1][mb_xy][idx4][0]);
    b.mv_y[1] = static_cast<int>(pDec->pMv[LIST_1][mb_xy][idx4][1]);
    b.inter_mode = is_skip ? "SKIP_BI" : (is_direct ? "DIRECT_BI" : "BI");
    b.compound_type = "BI";
    any_mv = true;
  } else if (has0) {
    b.mv_count = 1;
    b.refs[0] = std::max(0, std::min(7, ref0));
    b.mv_x[0] = static_cast<int>(pDec->pMv[LIST_0][mb_xy][idx4][0]);
    b.mv_y[0] = static_cast<int>(pDec->pMv[LIST_0][mb_xy][idx4][1]);
    b.inter_mode = is_skip ? "SKIP_L0" : (is_direct ? "DIRECT_L0" : "L0");
    any_mv = true;
  } else if (has1) {
    b.mv_count = 1;
    b.refs[0] = std::max(0, std::min(7, ref1));
    b.mv_x[0] = static_cast<int>(pDec->pMv[LIST_1][mb_xy][idx4][0]);
    b.mv_y[0] = static_cast<int>(pDec->pMv[LIST_1][mb_xy][idx4][1]);
    b.inter_mode = is_skip ? "SKIP_L1" : (is_direct ? "DIRECT_L1" : "L1");
    any_mv = true;
  } else {
    b.inter_mode = is_skip ? "SKIP" : (is_direct ? "DIRECT" : "INTER");
  }
}

static CapturedFrame capture_decoded_frame(PWelsDecoderContext pCtx) {
  CapturedFrame cf;
  if (!pCtx || !pCtx->pCurDqLayer || !pCtx->pDec) return cf;

  PDqLayer pDq = pCtx->pCurDqLayer;
  PPicture pDec = pCtx->pDec;

  int mb_w = pDq->iMbWidth;
  int mb_h = pDq->iMbHeight;
  if (mb_w <= 0 || mb_h <= 0) return cf;

  int frame_w = pDec->iWidthInPixel > 0 ? pDec->iWidthInPixel : (mb_w * 16);
  int frame_h = pDec->iHeightInPixel > 0 ? pDec->iHeightInPixel : (mb_h * 16);
  if (pCtx->pSps && pCtx->pSps->bFrameCroppingFlag) {
    int cw = frame_w - (pCtx->pSps->sFrameCrop.iLeftOffset + pCtx->pSps->sFrameCrop.iRightOffset) * 2;
    int ch = frame_h - (pCtx->pSps->sFrameCrop.iTopOffset + pCtx->pSps->sFrameCrop.iBottomOffset) * 2;
    if (cw > 0 && cw <= frame_w) frame_w = cw;
    if (ch > 0 && ch <= frame_h) frame_h = ch;
  }

  cf.width = frame_w;
  cf.height = frame_h;
  if (pCtx->eSliceType == I_SLICE) cf.frame_type = "I";
  else if (pCtx->eSliceType == P_SLICE) cf.frame_type = "P";
  else if (pCtx->eSliceType == B_SLICE) cf.frame_type = "B";
  else cf.frame_type = "UNKNOWN";

  if (pCtx->pSliceHeader) {
    cf.base_qp = pCtx->pSliceHeader->iSliceQp;
    cf.has_base_qp = true;
  } else if (pDq->pLumaQp) {
    cf.base_qp = static_cast<int>(pDq->pLumaQp[0]);
    cf.has_base_qp = true;
  }

  const uint32_t *mb_types = (pDec->pMbType != nullptr) ? pDec->pMbType : pDq->pMbType;
  if (!mb_types) return cf;

  cf.blocks.reserve(static_cast<size_t>(mb_w * mb_h * 4));

  for (int my = 0; my < mb_h; my++) {
    for (int mx = 0; mx < mb_w; mx++) {
      int mb_xy = my * mb_w + mx;
      int x0 = mx * 16;
      int y0 = my * 16;
      uint32_t mt = mb_types[mb_xy];

      bool has_qp = (pDq->pLumaQp != nullptr);
      int qp = has_qp ? static_cast<int>(pDq->pLumaQp[mb_xy]) : cf.base_qp;
      if (qp < 0) qp = 0;
      if (qp > 51) qp = 51;
      bool tx8x8 = (pDq->pTransformSize8x8Flag != nullptr && pDq->pTransformSize8x8Flag[mb_xy]);
      const char *tx_label = tx8x8 ? "8x8" : "4x4";

      /* 1. Intra macroblocks */
      if (IS_INTRA4x4(mt)) {
        for (int ry = 0; ry < 4; ry++) {
          for (int rx = 0; rx < 4; rx++) {
            int idx4 = ry * 4 + rx;
            int im = (pDq->pIntra4x4FinalMode != nullptr)
                ? static_cast<int>(pDq->pIntra4x4FinalMode[mb_xy][idx4])
                : -1;
            H264Block b;
            b.x = x0 + rx * 4;
            b.y = y0 + ry * 4;
            b.w = 4;
            b.h = 4;
            b.partition = "split";
            b.mode = "intra";
            b.intra_mode = i4_mode_name(im, false);
            b.tx_size = "4x4";
            b.has_qp = has_qp;
            b.qp = qp;
            b.has_quant_delta = has_qp && cf.has_base_qp;
            b.quant_delta = qp - cf.base_qp;
            push_clipped(cf.blocks, std::move(b), frame_w, frame_h);
          }
        }
        continue;
      }

      if (IS_INTRA8x8(mt)) {
        for (int sy = 0; sy < 2; sy++) {
          for (int sx = 0; sx < 2; sx++) {
            int idx4 = (sy * 2) * 4 + (sx * 2);
            int im = (pDq->pIntra4x4FinalMode != nullptr)
                ? static_cast<int>(pDq->pIntra4x4FinalMode[mb_xy][idx4])
                : -1;
            H264Block b;
            b.x = x0 + sx * 8;
            b.y = y0 + sy * 8;
            b.w = 8;
            b.h = 8;
            b.partition = "split";
            b.mode = "intra";
            b.intra_mode = i4_mode_name(im, true);
            b.tx_size = "8x8";
            b.has_qp = has_qp;
            b.qp = qp;
            b.has_quant_delta = has_qp && cf.has_base_qp;
            b.quant_delta = qp - cf.base_qp;
            push_clipped(cf.blocks, std::move(b), frame_w, frame_h);
          }
        }
        continue;
      }

      if (IS_INTRA16x16(mt) || mt == MB_TYPE_INTRA_PCM || IS_INTRA(mt)) {
        H264Block b;
        b.x = x0;
        b.y = y0;
        b.w = 16;
        b.h = 16;
        b.partition = "none";
        b.mode = "intra";
        if (mt == MB_TYPE_INTRA_PCM) {
          b.intra_mode = "I_PCM";
          b.tx_size = nullptr;
        } else {
          int im16 = (pDq->pIntraPredMode != nullptr)
              ? static_cast<int>(pDq->pIntraPredMode[mb_xy][7])
              : -1;
          b.intra_mode = i16_mode_name(im16);
          b.tx_size = "4x4";
        }
        b.has_qp = has_qp;
        b.qp = qp;
        b.has_quant_delta = has_qp && cf.has_base_qp;
        b.quant_delta = qp - cf.base_qp;
        push_clipped(cf.blocks, std::move(b), frame_w, frame_h);
        continue;
      }

      /* 2. Inter / Skip / Direct macroblocks */
      bool is_skip = IS_SKIP(mt);
      bool is_direct = IS_DIRECT(mt);

      if (IS_INTER_16x8(mt)) {
        const int y_off[2] = {0, 8};
        const int idx[2] = {0, 8};
        for (int p = 0; p < 2; p++) {
          H264Block b;
          b.x = x0;
          b.y = y0 + y_off[p];
          b.w = 16;
          b.h = 8;
          b.partition = "horz";
          b.mode = is_skip ? "skip" : "inter";
          b.skip = is_skip;
          b.tx_size = tx_label;
          b.has_qp = has_qp;
          b.qp = qp;
          b.has_quant_delta = has_qp && cf.has_base_qp;
          b.quant_delta = qp - cf.base_qp;
          fill_inter_mvs(b, pDec, mb_xy, idx[p], is_skip, is_direct, cf.any_mv);
          push_clipped(cf.blocks, std::move(b), frame_w, frame_h);
        }
        continue;
      }

      if (IS_INTER_8x16(mt)) {
        const int x_off[2] = {0, 8};
        const int idx[2] = {0, 2};
        for (int p = 0; p < 2; p++) {
          H264Block b;
          b.x = x0 + x_off[p];
          b.y = y0;
          b.w = 8;
          b.h = 16;
          b.partition = "vert";
          b.mode = is_skip ? "skip" : "inter";
          b.skip = is_skip;
          b.tx_size = tx_label;
          b.has_qp = has_qp;
          b.qp = qp;
          b.has_quant_delta = has_qp && cf.has_base_qp;
          b.quant_delta = qp - cf.base_qp;
          fill_inter_mvs(b, pDec, mb_xy, idx[p], is_skip, is_direct, cf.any_mv);
          push_clipped(cf.blocks, std::move(b), frame_w, frame_h);
        }
        continue;
      }

      if (IS_Inter_8x8(mt) || (mt & MB_TYPE_8x8_REF0) != 0) {
        for (int sub = 0; sub < 4; sub++) {
          int sx = (sub & 1) * 8;
          int sy = (sub >> 1) * 8;
          int base_idx4 = (sy / 4) * 4 + (sx / 4);
          uint32_t st = (pDq->pSubMbType != nullptr) ? pDq->pSubMbType[mb_xy][sub] : SUB_MB_TYPE_8x8;
          bool sub_direct = IS_DIRECT(st);

          if (IS_SUB_8x4(st)) {
            const int dy[2] = {0, 4};
            const int di[2] = {0, 4};
            for (int k = 0; k < 2; k++) {
              H264Block b;
              b.x = x0 + sx; b.y = y0 + sy + dy[k]; b.w = 8; b.h = 4;
              b.partition = "split"; b.mode = "inter"; b.tx_size = "4x4";
              b.has_qp = has_qp; b.qp = qp; b.has_quant_delta = has_qp && cf.has_base_qp; b.quant_delta = qp - cf.base_qp;
              fill_inter_mvs(b, pDec, mb_xy, base_idx4 + di[k], false, sub_direct, cf.any_mv);
              push_clipped(cf.blocks, std::move(b), frame_w, frame_h);
            }
          } else if (IS_SUB_4x8(st)) {
            const int dx[2] = {0, 4};
            const int di[2] = {0, 1};
            for (int k = 0; k < 2; k++) {
              H264Block b;
              b.x = x0 + sx + dx[k]; b.y = y0 + sy; b.w = 4; b.h = 8;
              b.partition = "split"; b.mode = "inter"; b.tx_size = "4x4";
              b.has_qp = has_qp; b.qp = qp; b.has_quant_delta = has_qp && cf.has_base_qp; b.quant_delta = qp - cf.base_qp;
              fill_inter_mvs(b, pDec, mb_xy, base_idx4 + di[k], false, sub_direct, cf.any_mv);
              push_clipped(cf.blocks, std::move(b), frame_w, frame_h);
            }
          } else if (IS_SUB_4x4(st)) {
            for (int py = 0; py < 2; py++) {
              for (int px = 0; px < 2; px++) {
                H264Block b;
                b.x = x0 + sx + px * 4; b.y = y0 + sy + py * 4; b.w = 4; b.h = 4;
                b.partition = "split"; b.mode = "inter"; b.tx_size = "4x4";
                b.has_qp = has_qp; b.qp = qp; b.has_quant_delta = has_qp && cf.has_base_qp; b.quant_delta = qp - cf.base_qp;
                fill_inter_mvs(b, pDec, mb_xy, base_idx4 + py * 4 + px, false, sub_direct, cf.any_mv);
                push_clipped(cf.blocks, std::move(b), frame_w, frame_h);
              }
            }
          } else {
            H264Block b;
            b.x = x0 + sx; b.y = y0 + sy; b.w = 8; b.h = 8;
            b.partition = "split"; b.mode = "inter"; b.tx_size = tx_label;
            b.has_qp = has_qp; b.qp = qp; b.has_quant_delta = has_qp && cf.has_base_qp; b.quant_delta = qp - cf.base_qp;
            fill_inter_mvs(b, pDec, mb_xy, base_idx4, false, sub_direct, cf.any_mv);
            push_clipped(cf.blocks, std::move(b), frame_w, frame_h);
          }
        }
        continue;
      }

      /* Default: 16x16 Inter / Skip / Direct */
      H264Block b;
      b.x = x0;
      b.y = y0;
      b.w = 16;
      b.h = 16;
      b.partition = partition_name(16, 16);
      b.mode = is_skip ? "skip" : "inter";
      b.skip = is_skip;
      b.tx_size = is_skip ? nullptr : tx_label;
      b.has_qp = has_qp;
      b.qp = qp;
      b.has_quant_delta = has_qp && cf.has_base_qp;
      b.quant_delta = qp - cf.base_qp;
      fill_inter_mvs(b, pDec, mb_xy, 0, is_skip, is_direct, cf.any_mv);
      push_clipped(cf.blocks, std::move(b), frame_w, frame_h);
    }
  }

  return cf;
}

static void emit_json(const CapturedFrame &cf, int frame_index) {
  std::printf("{\"codec\":\"h264\",\"producer\":\"ova-h264-openh264\",\"frameIndex\":%d,", frame_index);
  std::printf("\"width\":%d,\"height\":%d,\"frameType\":\"%s\",\"qpMax\":51,",
              cf.width, cf.height, cf.frame_type);
  if (cf.has_base_qp) std::printf("\"baseQp\":%d,", cf.base_qp);
  else std::printf("\"baseQp\":null,");

  std::printf("\"features\":[\"partition\",\"mode\",\"qindex\"");
  if (cf.any_mv) std::printf(",\"motion-vector\"");
  std::printf("],\"blocks\":[");

  for (size_t i = 0; i < cf.blocks.size(); i++) {
    const H264Block &b = cf.blocks[i];
    if (i > 0) std::putchar(',');
    std::printf("{\"blockId\":%zu,\"plane\":0,\"x\":%d,\"y\":%d,\"width\":%d,\"height\":%d,\"partition\":\"%s\",\"mode\":\"%s\",\"skip\":%s",
                i, b.x, b.y, b.w, b.h, b.partition, b.mode, b.skip ? "true" : "false");
    if (!b.intra_mode.empty()) std::printf(",\"intraMode\":\"%s\"", b.intra_mode.c_str());
    if (!b.inter_mode.empty()) std::printf(",\"interMode\":\"%s\"", b.inter_mode.c_str());
    if (b.tx_size) std::printf(",\"txSize\":\"%s\"", b.tx_size);
    if (b.compound_type) std::printf(",\"compoundType\":\"%s\"", b.compound_type);
    if (b.has_qp) std::printf(",\"qindex\":%d", b.qp);
    if (b.has_quant_delta) std::printf(",\"quantDelta\":%d", b.quant_delta);
    if (b.mv_count > 0) {
      std::printf(",\"refs\":[");
      for (int k = 0; k < b.mv_count; k++) {
        if (k > 0) std::putchar(',');
        std::printf("%d", b.refs[k]);
      }
      std::printf("],\"mv\":[");
      for (int k = 0; k < b.mv_count; k++) {
        if (k > 0) std::putchar(',');
        std::printf("{\"x\":%d,\"y\":%d,\"precision\":\"1/4 pel\"}", b.mv_x[k], b.mv_y[k]);
      }
      std::putchar(']');
    } else {
      std::printf(",\"refs\":[],\"mv\":[]");
    }
    std::putchar('}');
  }
  std::printf("]}\n");
}

struct NalSpan {
  size_t start; /* start of start-code */
  size_t nal_offset; /* byte immediately after start-code */
  size_t end;
  int nal_type;
};

static std::vector<NalSpan> scan_annexb_nals(const uint8_t *data, size_t size) {
  std::vector<NalSpan> nals;
  size_t i = 0;
  while (i + 3 <= size) {
    size_t sc_len = 0;
    if (data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 1) {
      sc_len = 3;
    } else if (i + 4 <= size && data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 0 && data[i + 3] == 1) {
      sc_len = 4;
    }
    if (sc_len > 0) {
      if (!nals.empty()) nals.back().end = i;
      size_t nal_off = i + sc_len;
      int ntype = (nal_off < size) ? (data[nal_off] & 0x1f) : 0;
      nals.push_back({i, nal_off, size, ntype});
      i = nal_off + 1;
    } else {
      i++;
    }
  }
  return nals;
}

static bool is_vcl_nal(int nal_type) {
  return nal_type >= 1 && nal_type <= 5;
}

static bool is_first_mb_zero(const uint8_t *data, const NalSpan &n) {
  if (n.nal_offset + 1 >= n.end) return true;
  /* In H.264 slice_header(), first_mb_in_slice is ue(v) at bit 0: value 0 encodes as leading bit 1. */
  return (data[n.nal_offset + 1] & 0x80) != 0;
}

int main(int argc, char **argv) {
  if (argc < 3) {
    std::fprintf(stderr, "Usage: %s <input.h264> <frame_index>\n", argv[0]);
    return 2;
  }
  const char *input_path = argv[1];
  int target_frame = std::atoi(argv[2]);
  if (target_frame < 0) {
    std::fprintf(stderr, "frame_index must be non-negative\n");
    return 1;
  }

  std::ifstream ifs(input_path, std::ios::binary | std::ios::ate);
  if (!ifs) {
    std::fprintf(stderr, "Failed to open input H.264 bitstream: %s\n", input_path);
    return 1;
  }
  std::streamsize file_size = ifs.tellg();
  if (file_size <= 0) {
    std::fprintf(stderr, "Input H.264 bitstream is empty\n");
    return 1;
  }
  ifs.seekg(0, std::ios::beg);
  std::vector<uint8_t> buf(static_cast<size_t>(file_size));
  if (!ifs.read(reinterpret_cast<char *>(buf.data()), file_size)) {
    std::fprintf(stderr, "Failed to read input H.264 bitstream\n");
    return 1;
  }

  auto nals = scan_annexb_nals(buf.data(), buf.size());
  if (nals.empty()) {
    std::fprintf(stderr, "No Annex-B NAL units found in input\n");
    return 1;
  }

  /* Group NAL units into Access Units (AUs). */
  std::vector<std::pair<size_t, size_t>> aus;
  size_t au_start = nals[0].start;
  bool seen_vcl = false;
  for (size_t idx = 0; idx < nals.size(); idx++) {
    const auto &n = nals[idx];
    bool vcl = is_vcl_nal(n.nal_type);
    if (seen_vcl && (!vcl || is_first_mb_zero(buf.data(), n))) {
      aus.push_back({au_start, n.start});
      au_start = n.start;
      seen_vcl = false;
    }
    if (vcl) seen_vcl = true;
  }
  aus.push_back({au_start, buf.size()});

  CWelsDecoder decoder;
  SDecodingParam dec_param;
  std::memset(&dec_param, 0, sizeof(dec_param));
  dec_param.sVideoProperty.eVideoBsType = VIDEO_BITSTREAM_AVC;
  dec_param.eEcActiveIdc = ERROR_CON_SLICE_COPY;
  dec_param.bParseOnly = false;

  int trace_level = WELS_LOG_QUIET;
  decoder.SetOption(DECODER_OPTION_TRACE_LEVEL, &trace_level);
  int thread_count = 0;
  decoder.SetOption(DECODER_OPTION_NUM_OF_THREADS, &thread_count);

  if (decoder.Initialize(&dec_param) != cmResultSuccess) {
    std::fprintf(stderr, "Failed to initialize OpenH264 decoder\n");
    return 1;
  }

  std::unordered_map<uint64_t, CapturedFrame> captured;
  int displayed_index = 0;
  bool emitted = false;
  uint64_t next_ts = 1;

  auto get_last_pic = [](PWelsDecoderContext pCtx) -> PPicture {
    if (!pCtx) return nullptr;
    if (pCtx->pDec) return pCtx->pDec;
    if (pCtx->pLastDecPicInfo && pCtx->pLastDecPicInfo->pPreviousDecodedPictureInDpb) {
      return pCtx->pLastDecPicInfo->pPreviousDecodedPictureInDpb;
    }
    return nullptr;
  };

  auto try_capture_current = [&](uint64_t fallback_ts) {
    if (!decoder.m_pDecThrCtx) return;
    PWelsDecoderContext pCtx = decoder.m_pDecThrCtx[0].pCtx;
    if (!pCtx || !pCtx->pCurDqLayer) return;
    PPicture pPic = get_last_pic(pCtx);
    if (!pPic) return;
    uint64_t ts = static_cast<uint64_t>(pPic->uiTimeStamp);
    if (ts == 0) ts = fallback_ts;
    if (ts == 0 || captured.find(ts) != captured.end()) return;
    PPicture saved_dec = pCtx->pDec;
    pCtx->pDec = pPic;
    CapturedFrame cf = capture_decoded_frame(pCtx);
    pCtx->pDec = saved_dec;
    if (!cf.blocks.empty()) {
      captured.emplace(ts, std::move(cf));
    }
  };

  auto check_output = [&](const SBufferInfo &info) -> bool {
    if (info.iBufferStatus != 1) return false;
    uint64_t out_ts = static_cast<uint64_t>(info.uiOutYuvTimeStamp);
    if (displayed_index == target_frame) {
      auto it = captured.find(out_ts);
      if (it != captured.end() && !it->second.blocks.empty()) {
        emit_json(it->second, target_frame);
        emitted = true;
        return true;
      }
      if (decoder.m_pDecThrCtx && decoder.m_pDecThrCtx[0].pCtx) {
        PWelsDecoderContext pCtx = decoder.m_pDecThrCtx[0].pCtx;
        PPicture pPic = get_last_pic(pCtx);
        if (pPic) {
          PPicture saved_dec = pCtx->pDec;
          pCtx->pDec = pPic;
          CapturedFrame cf = capture_decoded_frame(pCtx);
          pCtx->pDec = saved_dec;
          if (!cf.blocks.empty()) {
            emit_json(cf, target_frame);
            emitted = true;
            return true;
          }
        }
      }
    }
    captured.erase(out_ts);
    displayed_index++;
    return false;
  };

  for (const auto &au : aus) {
    uint8_t *dst[3] = {nullptr, nullptr, nullptr};
    SBufferInfo info;
    std::memset(&info, 0, sizeof(info));
    uint64_t cur_ts = next_ts++;
    info.uiInBsTimeStamp = cur_ts;

    decoder.DecodeFrameNoDelay(buf.data() + au.first, static_cast<int>(au.second - au.first), dst, &info);
    try_capture_current(cur_ts);
    if (check_output(info)) break;
  }

  if (!emitted) {
    int eos = 1;
    decoder.SetOption(DECODER_OPTION_END_OF_STREAM, &eos);
    for (int flush_iter = 0; flush_iter < 64 && !emitted; flush_iter++) {
      uint8_t *dst[3] = {nullptr, nullptr, nullptr};
      SBufferInfo info;
      std::memset(&info, 0, sizeof(info));
      decoder.FlushFrame(dst, &info);
      try_capture_current(0);
      if (info.iBufferStatus != 1) break;
      if (check_output(info)) break;
    }
  }

  decoder.Uninitialize();

  if (!emitted) {
    std::fprintf(stderr, "Frame %d was not decoded by OpenH264 (decoded %d frames)\n",
                 target_frame, displayed_index);
    return 1;
  }
  return 0;
}
