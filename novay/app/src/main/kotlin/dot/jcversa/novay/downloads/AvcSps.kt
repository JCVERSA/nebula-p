package dot.jcversa.novay.downloads

/**
 * Parseur SPS H.264 (V3.5) — PUR Kotlin, testable JVM.
 *
 * Extrait du Sequence Parameter Set : dimensions d'affichage (rognage
 * appliqué) et SAR (pixels non carrés) — exactement ce que le 480p
 * d'anime-sama déclare (852x480 affiché, SAR 640:639 → 16:9).
 *
 * Échoue proprement (null) sur un SPS exotique : le remuxeur bascule
 * alors sur le repli media3 — jamais de MP4 approximatif.
 */
object AvcSps {

    class SpsInfo(
        val width: Int,
        val height: Int,
        val sarNum: Int,
        val sarDen: Int,
        val profileIdc: Int,
        val levelIdc: Int
    )

    /** Parse un NAL SPS COMPLET (octet d'en-tête inclus). */
    fun parse(spsNal: ByteArray): SpsInfo? {
        if (spsNal.size < 4) return null
        return try {
            val bits = BitReader(spsNal, 1) // saute l'octet d'en-tête NAL
            val profileIdc = bits.readBits(8)
            bits.readBits(8) // contraintes
            val levelIdc = bits.readBits(8)
            bits.readUe() // seq_parameter_set_id

            var chromaFormat = 1 // 4:2:0 par défaut (profiles non High)
            if (profileIdc in intArrayOf(
                    100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135
                )
            ) {
                chromaFormat = bits.readUe()
                if (chromaFormat == 3) bits.readBit() // separate_colour_plane
                bits.readUe() // bit_depth_luma_minus8
                bits.readUe() // bit_depth_chroma_minus8
                bits.readBit() // qpprime_y_zero_transform_bypass
                if (bits.readBit() != 0) return null // scaling matrix : non géré
            }

            bits.readUe() // log2_max_frame_num_minus1
            when (bits.readUe()) { // pic_order_cnt_type
                0 -> bits.readUe()
                1 -> {
                    bits.readBit()
                    bits.readSe()
                    bits.readSe()
                    val cycles = bits.readUe()
                    repeat(cycles) { bits.readSe() }
                }
            }
            bits.readUe() // max_num_ref_frames
            bits.readBit() // gaps_in_frame_num_value_allowed
            val picWidthMbs = bits.readUe() + 1
            val picHeightMapUnits = bits.readUe() + 1
            val frameMbsOnly = bits.readBit()
            if (frameMbsOnly == 0) bits.readBit() // mb_adaptive_frame_field
            bits.readBit() // direct_8x8_inference
            var cropL = 0; var cropR = 0; var cropT = 0; var cropB = 0
            if (bits.readBit() != 0) { // frame_cropping
                cropL = bits.readUe(); cropR = bits.readUe()
                cropT = bits.readUe(); cropB = bits.readUe()
            }
            var sarNum = 1; var sarDen = 1
            if (bits.readBit() != 0) { // vui_parameters_present
                if (bits.readBit() != 0) { // aspect_ratio_info_present
                    val aspectIdc = bits.readBits(8)
                    if (aspectIdc == 255) {
                        sarNum = bits.readBits(16)
                        sarDen = bits.readBits(16)
                    } else if (aspectIdc in 1..16) {
                        val table = arrayOf(
                            1 to 1, 1 to 1, 12 to 11, 10 to 11, 16 to 11, 40 to 33,
                            24 to 11, 20 to 11, 32 to 11, 80 to 33, 18 to 11,
                            15 to 11, 64 to 33, 160 to 99, 4 to 3, 3 to 2
                        )
                        sarNum = table[aspectIdc - 1].first
                        sarDen = table[aspectIdc - 1].second
                    }
                }
                // Le reste du VUI est ignoré (pas nécessaire au mux).
            }

            // Unités de rognage selon le format de chroma et le frame type.
            val subWidth = when (chromaFormat) {
                0, 3 -> 1
                else -> 2
            }
            val subHeight = when (chromaFormat) {
                0, 3 -> 1
                2 -> 1
                else -> 2
            }
            val cropUnitX = subWidth
            val cropUnitY = subHeight * (2 - frameMbsOnly)
            val width = picWidthMbs * 16 - (cropL + cropR) * cropUnitX
            val height = (2 - frameMbsOnly) * picHeightMapUnits * 16 -
                (cropT + cropB) * cropUnitY
            if (width <= 0 || height <= 0) return null
            if (sarNum <= 0 || sarDen <= 0) { sarNum = 1; sarDen = 1 }
            SpsInfo(
                width = width,
                height = height,
                sarNum = sarNum,
                sarDen = sarDen,
                profileIdc = profileIdc,
                levelIdc = levelIdc
            )
        } catch (_: Exception) {
            null
        }
    }

    /** Lecteur de bits big-endian avec exp-Golomb. */
    private class BitReader(private val data: ByteArray, private var pos: Int) {
        private var bitPos = 0 // bit courant dans data[pos]

        fun readBit(): Int {
            if (pos >= data.size) throw IllegalStateException("SPS tronqué")
            val bit = (data[pos].toInt() shr (7 - bitPos)) and 1
            if (++bitPos == 8) { bitPos = 0; pos++ }
            return bit
        }

        fun readBits(n: Int): Int {
            var v = 0
            repeat(n) { v = (v shl 1) or readBit() }
            return v
        }

        fun readUe(): Int {
            var zeros = 0
            while (readBit() == 0) {
                if (++zeros > 32) throw IllegalStateException("exp-Golomb invalide")
            }
            var v = (1 shl zeros) - 1
            if (zeros > 0) v += readBits(zeros)
            return v
        }

        fun readSe(): Int {
            val v = readUe()
            return if (v % 2 == 0) -(v / 2) else (v + 1) / 2
        }
    }
}
