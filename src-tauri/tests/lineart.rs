//! Line-art fill and the colorize mask on scenes drawn as text.
//!
//! A scene is rows of characters: `#` black line, `.` white paper, space transparent, digit
//! `1` to `9` a gray anti-aliased edge (darker as it grows). The result is printed the same way
//! and compared with a snapshot, which shows where the fill leaked better than a pixel count.

#![allow(clippy::expect_used)]

use rinva_lib::lineart::{Coverage, FillRequest, Pixels, colorize, fill_region};

struct Scene {
    pixels: Vec<u8>,
    width: usize,
    height: usize,
}

impl Scene {
    fn new(rows: &[&str]) -> Self {
        let width = rows[0].chars().count();
        let mut pixels = Vec::with_capacity(width * rows.len() * 4);
        for row in rows {
            assert_eq!(
                row.chars().count(),
                width,
                "scene rows have the same length"
            );
            for cell in row.chars() {
                let pixel = match cell {
                    '#' => [0, 0, 0, 255],
                    '.' => [255, 255, 255, 255],
                    ' ' => [0, 0, 0, 0],
                    'r' => [255, 0, 0, 255],
                    'b' => [0, 0, 255, 255],
                    'g' => [0, 160, 0, 255],
                    digit => {
                        let level = digit.to_digit(10).expect("unknown scene character");
                        let value = 255 - (level * 255 / 10) as u8;
                        [value, value, value, 255]
                    }
                };
                pixels.extend_from_slice(&pixel);
            }
        }
        Self {
            pixels,
            width,
            height: rows.len(),
        }
    }

    fn view(&self) -> Pixels<'_> {
        Pixels::new(&self.pixels, self.width, self.height).expect("scene size")
    }

    fn fill(&self, x: usize, y: usize, gap: usize, expand: usize) -> Coverage {
        fill_region(
            self.view(),
            &FillRequest {
                x,
                y,
                tolerance: 32,
                contiguous: true,
                gap,
                expand,
            },
        )
        .expect("point inside the scene")
    }

    /// Coverage over the scene: `@` fully filled, letter `a` to `j` the soft-edge share in
    /// tenths, otherwise the scene's own character.
    fn show(&self, coverage: &Coverage, rows: &[&str]) -> String {
        let mut out = String::new();
        for (y, row) in rows.iter().enumerate() {
            for (x, cell) in row.chars().enumerate() {
                let rect = coverage.rect;
                let inside = x >= rect.x
                    && y >= rect.y
                    && x < rect.x + rect.width
                    && y < rect.y + rect.height;
                let alpha = if inside {
                    coverage.alpha[(y - rect.y) * rect.width + x - rect.x]
                } else {
                    0
                };
                out.push(match alpha {
                    255 => '@',
                    0 => cell,
                    partial => char::from(b'a' + (u16::from(partial) * 10 / 256) as u8),
                });
            }
            out.push('\n');
        }
        out
    }
}

/// A box with a three-pixel gap at the top and a sharp wedge inside.
const LEAKY_BOX: [&str; 18] = [
    "........................",
    "........................",
    "........................",
    "........................",
    "........................",
    ".....#####...######.....",
    ".....#............#.....",
    ".....#............#.....",
    ".....#...#........#.....",
    ".....#...##.......#.....",
    ".....#...#.#......#.....",
    ".....#...#..#.....#.....",
    ".....#...######...#.....",
    ".....#............#.....",
    ".....##############.....",
    "........................",
    "........................",
    "........................",
];

#[test]
fn fill_leaks_through_a_gap_when_closing_is_off() {
    let scene = Scene::new(&LEAKY_BOX);
    let coverage = scene.fill(7, 7, 0, 0);
    insta::assert_snapshot!(scene.show(&coverage, &LEAKY_BOX));
}

#[test]
fn closed_gap_keeps_the_fill_inside_and_reaches_the_lines() {
    let scene = Scene::new(&LEAKY_BOX);
    let coverage = scene.fill(7, 7, 3, 0);
    insta::assert_snapshot!(scene.show(&coverage, &LEAKY_BOX));
}

#[test]
fn closed_gap_keeps_the_outside_fill_outside() {
    let scene = Scene::new(&LEAKY_BOX);
    let coverage = scene.fill(0, 0, 3, 0);
    insta::assert_snapshot!(scene.show(&coverage, &LEAKY_BOX));
}

/// An anti-aliased line: the light edge is within tolerance, the dark one is not.
const SOFT_LINE: [&str; 5] = [
    "....3793....",
    "....3793....",
    "....3793....",
    "....3793....",
    "....3793....",
];

#[test]
fn expansion_stops_at_the_middle_of_the_line() {
    let scene = Scene::new(&SOFT_LINE);
    let coverage = scene.fill(0, 0, 0, 4);
    insta::assert_snapshot!(scene.show(&coverage, &SOFT_LINE));
}

#[test]
fn expansion_ends_with_a_soft_edge_under_a_thick_line() {
    const THICK_LINE: [&str; 3] = ["...3799999973...", "...3799999973...", "...3799999973..."];
    let scene = Scene::new(&THICK_LINE);
    let coverage = scene.fill(0, 1, 0, 3);
    insta::assert_snapshot!(scene.show(&coverage, &THICK_LINE));
}

/// On a transparent layer a line differs from emptiness only by alpha.
#[test]
fn fill_on_a_transparent_layer_stops_at_opaque_lines() {
    const RINGS: [&str; 5] = ["       ", " ##### ", " #   # ", " ##### ", "       "];
    let scene = Scene::new(&RINGS);
    let coverage = scene.fill(3, 2, 0, 0);
    insta::assert_snapshot!(scene.show(&coverage, &RINGS));
}

/// Without gap closing and expansion the fill must cover exactly what a 4-neighbor flood does,
/// checked on a shape with a neck, a dead end and a second cut-off patch of the same color.
#[test]
fn span_fill_covers_the_same_area_as_a_pixel_walk() {
    const SHAPE: [&str; 8] = [
        "..#####.", "..#...#.", "..#.#.#.", "..#.#.#.", "..###.#.", "....#.#.", "..#####.",
        "###....#",
    ];
    let scene = Scene::new(&SHAPE);
    let (width, height) = (scene.width, scene.height);
    let cell = |x: usize, y: usize| SHAPE[y].as_bytes()[x];

    let walk = |start: (usize, usize)| {
        let target = cell(start.0, start.1);
        let mut seen = vec![false; width * height];
        let mut queue = std::collections::VecDeque::from([start]);
        seen[start.1 * width + start.0] = true;
        let mut filled = vec![false; width * height];
        while let Some((x, y)) = queue.pop_front() {
            if cell(x, y) != target {
                continue;
            }
            filled[y * width + x] = true;
            let neighbours = [
                x.checked_sub(1).map(|nx| (nx, y)),
                (x + 1 < width).then_some((x + 1, y)),
                y.checked_sub(1).map(|ny| (x, ny)),
                (y + 1 < height).then_some((x, y + 1)),
            ];
            for (nx, ny) in neighbours.into_iter().flatten() {
                if !seen[ny * width + nx] {
                    seen[ny * width + nx] = true;
                    queue.push_back((nx, ny));
                }
            }
        }
        filled
    };

    for start in [(0usize, 0usize), (2, 0), (4, 2), (7, 7)] {
        let coverage = scene.fill(start.0, start.1, 0, 0);
        let rect = coverage.rect;
        let painted: Vec<bool> = (0..width * height)
            .map(|index| {
                let (x, y) = (index % width, index / width);
                x >= rect.x
                    && y >= rect.y
                    && x < rect.x + rect.width
                    && y < rect.y + rect.height
                    && coverage.alpha[(y - rect.y) * rect.width + x - rect.x] == 255
            })
            .collect();
        assert_eq!(painted, walk(start), "start {start:?}");
    }
}

#[test]
fn non_contiguous_fill_covers_every_similar_pixel() {
    const ISLANDS: [&str; 4] = ["..#..", "#####", "..#..", "..#.."];
    let scene = Scene::new(&ISLANDS);

    let coverage = fill_region(
        scene.view(),
        &FillRequest {
            x: 0,
            y: 0,
            tolerance: 32,
            contiguous: false,
            gap: 0,
            expand: 0,
        },
    )
    .expect("point inside the scene");

    let painted: Vec<bool> = coverage.alpha.iter().map(|&value| value == 255).collect();
    let paper: Vec<bool> = ISLANDS
        .iter()
        .flat_map(|row| row.chars().map(|cell| cell == '.'))
        .collect();
    assert_eq!((coverage.rect.width, coverage.rect.height), (5, 4));
    assert_eq!(painted, paper);
}

#[test]
fn fill_outside_the_image_is_refused() {
    let scene = Scene::new(&SOFT_LINE);
    let request = FillRequest {
        x: scene.width,
        y: 0,
        tolerance: 0,
        contiguous: true,
        gap: 0,
        expand: 0,
    };
    assert!(fill_region(scene.view(), &request).is_none());
}

/// Two regions behind a line with a gap, and the background around them.
const TWO_ROOMS: [&str; 9] = [
    "...............",
    ".#############.",
    ".#.....#.....#.",
    ".#...........#.",
    ".#...........#.",
    ".#.....#.....#.",
    ".#.....#.....#.",
    ".#############.",
    "...............",
];

/// Hints for [`TWO_ROOMS`]: red left, blue right, green outside. The blue stroke carelessly
/// starts on the wall between the rooms.
const TWO_ROOMS_HINTS: [&str; 9] = [
    "  g            ",
    "               ",
    "       bbbbb   ",
    "   rr          ",
    "               ",
    "               ",
    "               ",
    "               ",
    "               ",
];

fn colorized(gap: usize, hint_rows: &[&str]) -> String {
    let lineart = Scene::new(&TWO_ROOMS);
    let hints = Scene::new(hint_rows);
    let result = colorize(lineart.view(), hints.view(), gap).expect("scenes of the same size");

    let mut out = String::new();
    for (index, pixel) in result.pixels.as_chunks::<4>().0.iter().enumerate() {
        out.push(match *pixel {
            [_, _, _, 0] => ' ',
            [255, 0, 0, _] => 'r',
            [0, 0, 255, _] => 'b',
            [0, 160, 0, _] => 'g',
            _ => '?',
        });
        if (index + 1) % lineart.width == 0 {
            out.push('\n');
        }
    }
    let colors: Vec<String> = result
        .colors
        .iter()
        .map(|[red, green, blue]| format!("{red},{green},{blue}"))
        .collect();
    format!("{out}{}", colors.join(" "))
}

#[test]
fn colorize_splits_rooms_at_the_gap() {
    insta::assert_snapshot!(colorized(4, &TWO_ROOMS_HINTS));
}

#[test]
fn colorize_without_gap_closing_lets_colors_meet_anywhere() {
    insta::assert_snapshot!(colorized(0, &TWO_ROOMS_HINTS));
}

#[test]
fn colorize_gives_unmarked_rooms_to_a_neighbour() {
    let mut rows = ["               "; 9];
    rows[3] = "   rr          ";
    insta::assert_snapshot!(colorized(4, &rows));
    assert_eq!(colorized(4, &["               "; 9]).trim(), "");
}
