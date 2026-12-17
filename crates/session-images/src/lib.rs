//! Optional pixel analysis. Input and output belong to one disposable instance.
//! Never edit archive bytes or infer a file path from transcript data.
use image_webp::{ColorType, WebPDecoder, WebPEncoder};
use std::{cell::RefCell, io::Cursor};

use zune_jpeg::{
    JpegDecoder,
    zune_core::{bytestream::ZCursor, colorspace::ColorSpace, options::DecoderOptions},
};

const MAX_INPUT: usize = 64 << 20;
const MAX_PIXELS: u64 = 16 << 20;
const INVALID: i32 = -1;
const LIMIT: i32 = -2;
type Result<T> = std::result::Result<T, i32>;

struct Image {
    width: u32,
    height: u32,
    rgba: Vec<u8>,
}
fn pixel_count(w: u32, h: u32) -> Result<usize> {
    let n = u64::from(w) * u64::from(h);
    if n == 0 {
        return Err(INVALID);
    }
    if n > MAX_PIXELS || w > 16383 || h > 16383 {
        return Err(LIMIT);
    }
    Ok(n as usize)
}

fn rgb_to_rgba(frame: &[u8]) -> Vec<u8> {
    frame
        .as_chunks::<3>()
        .0
        .iter()
        .flat_map(|c| [c[0], c[1], c[2], 255])
        .collect()
}

fn decode_webp(bytes: &[u8]) -> Result<(u32, u32, Vec<u8>, bool)> {
    let mut decoder = WebPDecoder::new(Cursor::new(bytes)).map_err(|_| INVALID)?;
    decoder.set_memory_limit(MAX_INPUT);
    if decoder.is_animated() {
        return Err(INVALID);
    }
    let (width, height) = decoder.dimensions();
    let n = pixel_count(width, height)?;
    let alpha = decoder.has_alpha();
    let mut frame = vec![0; n * if alpha { 4 } else { 3 }];
    decoder.read_image(&mut frame).map_err(|_| INVALID)?;
    Ok((width, height, frame, alpha))
}

fn decode(bytes: Vec<u8>, w: u32, h: u32) -> Result<Image> {
    if w != 0 || h != 0 {
        if bytes.len() != pixel_count(w, h)? * 4 {
            return Err(INVALID);
        }
        return Ok(Image {
            width: w,
            height: h,
            rgba: bytes,
        });
    }
    if bytes.len() > MAX_INPUT / 2 {
        return Err(LIMIT);
    }
    if bytes.starts_with(&[0xff, 0xd8]) {
        let opts = DecoderOptions::new_safe()
            .set_max_width(16383)
            .set_max_height(16383)
            .jpeg_set_out_colorspace(ColorSpace::RGBA);
        let mut decoder = JpegDecoder::new_with_options(ZCursor::new(bytes.as_slice()), opts);
        decoder.decode_headers().map_err(|_| INVALID)?;
        let info = decoder.info().ok_or(INVALID)?;
        let (width, height) = (u32::from(info.width), u32::from(info.height));
        let n = pixel_count(width, height)?;
        let rgba = decoder.decode().map_err(|_| INVALID)?;
        if rgba.len() != n * 4 {
            return Err(INVALID);
        }
        return Ok(Image {
            width,
            height,
            rgba,
        });
    }
    if bytes.starts_with(b"RIFF") {
        let (width, height, frame, alpha) = decode_webp(&bytes)?;
        let rgba = if alpha { frame } else { rgb_to_rgba(&frame) };
        return Ok(Image {
            width,
            height,
            rgba,
        });
    }
    let mut decoder = png::Decoder::new(Cursor::new(bytes));
    decoder.set_ignore_text_chunk(true);
    decoder.set_ignore_iccp_chunk(true);
    decoder.set_transformations(png::Transformations::EXPAND);
    let mut reader = decoder.read_info().map_err(|_| INVALID)?;
    let info = reader.info();
    let (width, height) = (info.width, info.height);
    let n = pixel_count(width, height)?;
    if info.animation_control.is_some() || info.bit_depth == png::BitDepth::Sixteen {
        return Err(INVALID);
    }
    let mut frame = vec![0; reader.output_buffer_size().ok_or(LIMIT)?];
    let out = reader.next_frame(&mut frame).map_err(|_| INVALID)?;
    reader.finish().map_err(|_| INVALID)?;
    let rgba = match out.color_type {
        png::ColorType::Rgba => frame,
        png::ColorType::Rgb => rgb_to_rgba(&frame),
        png::ColorType::Grayscale => frame.into_iter().flat_map(|v| [v, v, v, 255]).collect(),
        png::ColorType::GrayscaleAlpha => frame
            .as_chunks::<2>()
            .0
            .iter()
            .flat_map(|c| [c[0], c[0], c[0], c[1]])
            .collect(),
        png::ColorType::Indexed => return Err(INVALID),
    };
    if rgba.len() != 4 * n {
        return Err(INVALID);
    }
    Ok(Image {
        width,
        height,
        rgba,
    })
}

// Difference hash on a 9 x 8 grid, with RGB composited on white.
// Include mean color and alpha so flat colors do not all look alike.
fn signature(img: &Image) -> (u64, [u8; 4]) {
    let w = img.width as usize;
    let h = img.height as usize;
    let mut colors = [0u64; 4];
    let mut cells = [0u64; 72];
    let mut counts = [0u32; 72];
    for (y, row) in img.rgba.chunks_exact(4 * w).enumerate() {
        let base = y * 8 / h * 9;
        for (x, &[r, g, b, a]) in row.as_chunks::<4>().0.iter().enumerate() {
            let idx = base + x * 9 / w;
            let alpha = u32::from(a);
            let [r, g, b] = [r, g, b].map(|v| 255 - (255 - u32::from(v)) * alpha / 255);
            cells[idx] += u64::from(77 * r + 150 * g + 29 * b);
            counts[idx] += 1;
            for (sum, v) in colors.iter_mut().zip([r, g, b, alpha]) {
                *sum += u64::from(v)
            }
        }
    }
    let mut bits = 0;
    for y in 0..8 {
        let mut previous = 0;
        for x in 0..9 {
            let i = y * 9 + x;
            let value = if counts[i] > 0 {
                cells[i] / u64::from(counts[i])
            } else {
                let p = 4 * ((y * h / 8) * w + x * w / 9);
                let px = &img.rgba[p..p + 4];
                let channel = |i: usize| 255 - (255 - u64::from(px[i])) * u64::from(px[3]) / 255;
                77 * channel(0) + 150 * channel(1) + 29 * channel(2)
            };
            if x > 0 {
                bits = (bits << 1) | u64::from(value > previous)
            }
            previous = value;
        }
    }
    (bits, colors.map(|c| (c / (w * h) as u64) as u8))
}

fn encode(img: &Image) -> Result<Vec<u8>> {
    let mut out = Vec::new();
    WebPEncoder::new(&mut out)
        .encode(&img.rgba, img.width, img.height, ColorType::Rgba8)
        .map_err(|_| INVALID)?;
    // A codec that normalizes even fully transparent pixels must not pass.
    let (width, height, check, alpha) = decode_webp(&out)?;
    if (width, height) != (img.width, img.height) {
        return Err(INVALID);
    }
    let same = if alpha {
        check == img.rgba
    } else {
        check
            .as_chunks::<3>()
            .0
            .iter()
            .zip(img.rgba.as_chunks::<4>().0)
            .all(|(rgb, rgba)| rgb == &rgba[..3] && rgba[3] == 255)
    };
    if !same {
        return Err(INVALID);
    }
    Ok(out)
}

thread_local! {static BUFFER:RefCell<Vec<u8>>=const {RefCell::new(Vec::new())};}
#[unsafe(no_mangle)]
pub extern "C" fn reserve(len: usize) -> *mut u8 {
    if len > MAX_INPUT {
        return std::ptr::null_mut();
    }
    BUFFER.with_borrow_mut(|v| {
        v.resize(len, 0);
        v.as_mut_ptr()
    })
}
#[unsafe(no_mangle)]
pub extern "C" fn output() -> *const u8 {
    BUFFER.with_borrow(|v| v.as_ptr())
}

fn analyze(w: u32, h: u32, webp: bool) -> Result<i32> {
    let img = decode(BUFFER.take(), w, h)?;
    let (hash, mean) = signature(&img);
    let data = if webp { encode(&img)? } else { Vec::new() };
    BUFFER.with_borrow_mut(|out| {
        out.reserve(20 + data.len());
        out.extend_from_slice(&img.width.to_le_bytes());
        out.extend_from_slice(&img.height.to_le_bytes());
        out.extend_from_slice(&hash.to_le_bytes());
        out.extend_from_slice(&mean);
        out.extend_from_slice(&data);
        Ok(out.len() as i32)
    })
}
#[unsafe(no_mangle)]
pub extern "C" fn inspect(w: u32, h: u32, webp: bool) -> i32 {
    analyze(w, h, webp).unwrap_or_else(|code| code)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn lossless_including_hidden_color() {
        for width in [1, 2, 7, 19, 128] {
            let data = (0..width * 17)
                .flat_map(|i| [i as u8, 31, 234, (i * 19) as u8])
                .collect();
            let img = decode(data, width, 17).unwrap();
            assert_eq!(&encode(&img).unwrap()[12..16], b"VP8L");
        }
    }
    #[test]
    fn rejects_invalid_inputs() {
        assert!(decode(vec![0; 20], 0, 0).is_err());
        assert_eq!(pixel_count(16384, 1), Err(LIMIT));
        assert_eq!(pixel_count(4097, 4096), Err(LIMIT));
    }
}
