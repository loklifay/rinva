use serde::{Deserialize, Serialize};
use std::collections::HashMap;

// Every settings enum ends with a `#[serde(other)]` default variant (serde requires it last), so
// an unknown value after a version rollback does not fail parsing all of settings.json.

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[derive(Default)]
pub enum Theme {
    Light,
    Dark,
    #[default]
    #[serde(other)]
    System,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[derive(Default)]
pub enum AutoOption {
    Yes,
    No,
    #[default]
    #[serde(other)]
    Auto,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[derive(Default)]
pub enum BackgroundType {
    Transparent,
    Color,
    #[default]
    #[serde(other)]
    Checkerboard,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[derive(Default)]
pub enum SortBy {
    /// Modification date.
    Date,
    Created,
    /// Capture date from EXIF or XMP (see [`crate::date_taken::read`]).
    Taken,
    /// Localized file type name, as in the Explorer "Type" column (see
    /// [`crate::commands::directory::get_type_names`]).
    Type,
    Size,
    Rating,
    #[default]
    #[serde(other)]
    Name,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[derive(Default)]
pub enum SortOrder {
    Desc,
    #[default]
    #[serde(other)]
    Asc,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[derive(Default)]
pub enum GroupBy {
    Name,
    Date,
    Type,
    Size,
    #[default]
    #[serde(other)]
    None,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[derive(Default)]
pub enum SlideshowTransition {
    Slide,
    None,
    #[default]
    #[serde(other)]
    Fade,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundSettings {
    #[serde(rename = "type", default = "default_bg_type")]
    pub bg_type: BackgroundType,
    #[serde(default = "default_bg_color")]
    pub color: String,
}

fn default_bg_type() -> BackgroundType {
    BackgroundSettings::default().bg_type
}

fn default_bg_color() -> String {
    BackgroundSettings::default().color
}

impl Default for BackgroundSettings {
    fn default() -> Self {
        Self {
            bg_type: BackgroundType::Checkerboard,
            color: "#808080".to_string(),
        }
    }
}

/// Accent color preset, or a custom one. `Mono` is maximum contrast to the background; the other
/// variants are base hues whose lightness the frontend adjusts to the theme.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[derive(Default)]
pub enum AccentPreset {
    Blue,
    Indigo,
    Sky,
    Teal,
    Green,
    Lime,
    Amber,
    Orange,
    Red,
    Pink,
    Purple,
    Custom,
    #[default]
    #[serde(other)]
    Mono,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccentSettings {
    #[serde(default)]
    pub preset: AccentPreset,
    /// Custom color, kept while a preset is selected.
    #[serde(default = "default_accent_custom")]
    pub custom: String,
    /// Use the chosen hue as is, without adjusting lightness to the theme. Accent text and the
    /// focus ring may then fall below the 4.5:1 readability threshold.
    #[serde(default)]
    pub exact: bool,
}

fn default_accent_custom() -> String {
    AccentSettings::default().custom
}

impl Default for AccentSettings {
    fn default() -> Self {
        Self {
            preset: AccentPreset::Mono,
            custom: "#3b82f6".to_string(),
            exact: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppearanceSettings {
    #[serde(default)]
    pub theme: Theme,
    #[serde(default)]
    pub app_icon: AppIconStyle,
    #[serde(default = "default_language")]
    pub language: String,
    #[serde(default)]
    pub windowed_background: BackgroundSettings,
    #[serde(default)]
    pub fullscreen_background: BackgroundSettings,
    #[serde(default = "default_thumbnail_size")]
    pub thumbnail_size: u32,
    #[serde(default)]
    pub show_thumbnails_default: AutoOption,
    #[serde(default = "default_max_zoom")]
    pub max_zoom_percent: u32,
    #[serde(default = "default_window_opacity")]
    pub window_opacity: u32,
    #[serde(default = "default_fullscreen_opacity")]
    pub fullscreen_opacity: u32,
    #[serde(default = "default_image_info_opacity")]
    pub image_info_opacity: u32,
    #[serde(default = "default_true")]
    pub last_thumbnails_visible: bool,
    #[serde(default)]
    pub settings_nav_collapsed: bool,
    #[serde(default)]
    pub details_panel_position: DetailsPanelPosition,
    #[serde(default = "default_details_panel_width")]
    pub details_panel_width: u32,
    #[serde(default = "default_settings_scale")]
    pub settings_scale: u32,
    /// Interface scale in percent on top of the Windows scale.
    #[serde(default = "default_interface_scale")]
    pub interface_scale: u32,
    #[serde(default)]
    pub mode_scale: ModeScaleSettings,
    #[serde(default)]
    pub gallery_preview_background: BackgroundSettings,
    #[serde(default)]
    pub breadcrumbs_visibility: BreadcrumbsVisibility,
    #[serde(default)]
    pub accent: AccentSettings,
}

/// Interface scale of each mode in percent, on top of the shared scale.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModeScaleSettings {
    #[serde(default = "default_interface_scale")]
    pub viewer: u32,
    #[serde(default = "default_interface_scale")]
    pub gallery: u32,
    #[serde(default = "default_interface_scale")]
    pub designer: u32,
}

impl Default for ModeScaleSettings {
    fn default() -> Self {
        Self {
            viewer: 100,
            gallery: 100,
            designer: 100,
        }
    }
}

impl Default for AppearanceSettings {
    fn default() -> Self {
        Self {
            theme: Theme::System,
            app_icon: AppIconStyle::Auto,
            language: "system".to_string(),
            windowed_background: BackgroundSettings::default(),
            fullscreen_background: BackgroundSettings::default(),
            thumbnail_size: 50,
            show_thumbnails_default: AutoOption::Auto,
            max_zoom_percent: 600,
            window_opacity: 100,
            fullscreen_opacity: 40,
            image_info_opacity: 80,
            last_thumbnails_visible: true,
            settings_nav_collapsed: true,
            details_panel_position: DetailsPanelPosition::TopRight,
            details_panel_width: 320,
            settings_scale: 100,
            interface_scale: 100,
            mode_scale: ModeScaleSettings::default(),
            gallery_preview_background: BackgroundSettings::default(),
            breadcrumbs_visibility: BreadcrumbsVisibility::Hover,
            accent: AccentSettings::default(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowSettings {
    // The alias reads values saved under the old field name before the frontend migration.
    #[serde(default, alias = "startFullscreen")]
    pub start_maximized: bool,
    #[serde(default = "default_true")]
    pub auto_hide_panel_in_fullscreen: bool,
    #[serde(default = "default_true")]
    pub remember_size: bool,
    #[serde(default)]
    pub resident_mode: bool,
    // Explorer thumbnail provider for .svg (shell extension). Off by default since enabling it
    // registers a COM DLL in the user registry.
    #[serde(default)]
    pub svg_explorer_thumbnails: bool,
    pub last_width: Option<u32>,
    pub last_height: Option<u32>,
    pub last_x: Option<i32>,
    pub last_y: Option<i32>,
}

impl Default for WindowSettings {
    fn default() -> Self {
        Self {
            start_maximized: false,
            auto_hide_panel_in_fullscreen: true,
            remember_size: true,
            resident_mode: false,
            svg_explorer_thumbnails: false,
            last_width: None,
            last_height: None,
            last_x: None,
            last_y: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[derive(Default)]
pub enum WheelMode {
    Navigate,
    #[default]
    #[serde(other)]
    Zoom,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[derive(Default)]
pub enum ThumbnailInteractionMode {
    Resize,
    Scroll,
    #[default]
    #[serde(other)]
    Navigate,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[derive(Default)]
pub enum HideOnFocusLoss {
    No,
    Fullscreen,
    #[default]
    #[serde(other)]
    Yes,
}

/// View of the next frame when paging. Opening another folder fits the frame for every value,
/// since a view saved from the previous series does not apply there.
/// File format a copied image takes on the clipboard.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum CopyFormat {
    Webp,
    #[default]
    #[serde(other)]
    Original,
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CopyWebpGroup {
    pub id: &'static str,
    pub extensions: &'static [&'static str],
    pub default_on: bool,
}

/// Every readable extension except `webp`, in exactly one group. Off by default: JPEG (a second
/// lossy pass), AVIF (usually smaller than WebP already) and SVG (rasterized).
pub const COPY_WEBP_GROUPS: &[CopyWebpGroup] = &[
    CopyWebpGroup {
        id: "lossless",
        extensions: &["png", "bmp", "gif", "tiff", "tif", "ico"],
        default_on: true,
    },
    CopyWebpGroup {
        id: "heic",
        extensions: &["heic", "heif", "jxl"],
        default_on: true,
    },
    CopyWebpGroup {
        id: "raw",
        extensions: crate::utils::RAW_EXTENSIONS,
        default_on: true,
    },
    CopyWebpGroup {
        id: "jpeg",
        extensions: &["jpg", "jpeg"],
        default_on: false,
    },
    CopyWebpGroup {
        id: "avif",
        extensions: &["avif"],
        default_on: false,
    },
    CopyWebpGroup {
        id: "svg",
        extensions: &["svg"],
        default_on: false,
    },
];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[derive(Default)]
pub enum ZoomOnNavigate {
    Keep,
    Actual,
    #[default]
    #[serde(other)]
    Fit,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[derive(Default)]
pub enum MagnifierActivation {
    Toggle,
    #[default]
    #[serde(other)]
    Hold,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
#[derive(Default)]
pub enum DetailsPanelPosition {
    TopLeft,
    BottomLeft,
    #[default]
    #[serde(other)]
    TopRight,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[derive(Default)]
pub enum BreadcrumbsVisibility {
    Always,
    #[default]
    #[serde(other)]
    Hover,
}

/// Taskbar and tray icon tone. `Light` is the original white icon for a dark taskbar, `Dark` the
/// inverted one for a light taskbar.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[derive(Default)]
pub enum AppIconStyle {
    Light,
    Dark,
    /// Follows the Windows taskbar theme, not the window theme; they differ in the custom mode.
    #[default]
    #[serde(other)]
    Auto,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MagnifierSettings {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_magnifier_key")]
    pub key: String,
    #[serde(default)]
    pub activation: MagnifierActivation,
    #[serde(default = "default_magnifier_zoom")]
    pub zoom: f32,
    #[serde(default = "default_magnifier_size")]
    pub size: u32,
}

impl Default for MagnifierSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            key: "Z".to_string(),
            activation: MagnifierActivation::Hold,
            zoom: 2.0,
            size: 200,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
#[derive(Default)]
pub enum ColorPickerPosition {
    TopRight,
    BottomLeft,
    #[default]
    #[serde(other)]
    TopLeft,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[derive(Default)]
pub enum ColorPickerActivation {
    Toggle,
    #[default]
    #[serde(other)]
    Hold,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ColorPickerSettings {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub position: ColorPickerPosition,
    #[serde(default)]
    pub activation: ColorPickerActivation,
}

impl Default for ColorPickerSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            position: ColorPickerPosition::TopLeft,
            activation: ColorPickerActivation::Hold,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
#[derive(Default)]
pub enum MiniMapPosition {
    TopLeft,
    TopRight,
    BottomLeft,
    #[default]
    #[serde(other)]
    BottomRight,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MiniMapSettings {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub position: MiniMapPosition,
    #[serde(default = "default_mini_map_scale")]
    pub scale: u32,
}

fn default_mini_map_scale() -> u32 {
    100
}

impl Default for MiniMapSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            position: MiniMapPosition::BottomRight,
            scale: 100,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[derive(Default)]
pub enum CropGridMode {
    Fixed,
    #[default]
    #[serde(other)]
    Adaptive,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CropSettings {
    #[serde(default = "default_crop_grid_color")]
    pub grid_color: String,
    #[serde(default)]
    pub grid_mode: CropGridMode,
    /// Write the crop result over the source file. Off by default: the application has no undo
    /// for cropping, so the original is not touched without explicit consent.
    #[serde(default)]
    pub overwrite_original: bool,
}

impl Default for CropSettings {
    fn default() -> Self {
        Self {
            grid_color: "#ffffff".to_string(),
            grid_mode: CropGridMode::Adaptive,
            overwrite_original: false,
        }
    }
}

fn default_crop_grid_color() -> String {
    "#ffffff".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[derive(Default)]
pub enum ViewMode {
    Gallery,
    Designer,
    #[default]
    #[serde(other)]
    Viewer,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesignerCanvasBackground {
    #[serde(default = "default_checkerboard_type")]
    #[serde(rename = "type")]
    pub bg_type: String,
    #[serde(default = "default_canvas_bg_color")]
    pub color: String,
    #[serde(default = "default_checkerboard_size")]
    pub checkerboard_size: u32,
    #[serde(default = "default_checkerboard_color1")]
    pub checkerboard_color1: String,
    #[serde(default = "default_checkerboard_color2")]
    pub checkerboard_color2: String,
}

impl Default for DesignerCanvasBackground {
    fn default() -> Self {
        Self {
            bg_type: "checkerboard".to_string(),
            color: "#808080".to_string(),
            checkerboard_size: 16,
            checkerboard_color1: "#333333".to_string(),
            checkerboard_color2: "#222222".to_string(),
        }
    }
}

fn default_checkerboard_type() -> String {
    "checkerboard".to_string()
}
fn default_canvas_bg_color() -> String {
    "#808080".to_string()
}
fn default_checkerboard_size() -> u32 {
    16
}
fn default_checkerboard_color1() -> String {
    "#333333".to_string()
}
fn default_checkerboard_color2() -> String {
    "#222222".to_string()
}

/// Brush preset: a name and all shape parameters at once. Default preset names are not
/// translated, since users rename them and add their own.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrushPreset {
    pub name: String,
    pub size: u32,
    pub hardness: u32,
    pub opacity: u32,
    pub flow: u32,
    pub angle: f64,
    pub roundness: u32,
    pub spacing: u32,
    pub scatter: u32,
    /// Image tip from the designer library (`tip:…`); without it the tip is round. The PNG stays
    /// in the library, not in settings.json.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tip: Option<String>,
    /// Brush dynamics bindings; without the field a preset leaves dynamics unchanged. Opaque JSON,
    /// as with the style in [`DesignerLibraryStyle`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dynamics: Option<serde_json::Value>,
}

/// The soft round brush is fully specified and is the base; the other built-in presets override
/// only what differs.
fn default_brush_presets() -> Vec<BrushPreset> {
    let soft_round = BrushPreset {
        name: "Soft round".to_string(),
        size: 20,
        hardness: 0,
        opacity: 100,
        flow: 100,
        angle: 0.0,
        roundness: 100,
        spacing: 25,
        scatter: 0,
        tip: None,
        dynamics: None,
    };
    let hard_round = BrushPreset {
        name: "Hard round".to_string(),
        hardness: 100,
        ..soft_round.clone()
    };
    let flat = BrushPreset {
        name: "Flat".to_string(),
        size: 40,
        hardness: 100,
        angle: 45.0,
        roundness: 20,
        spacing: 10,
        ..soft_round.clone()
    };
    let spatter = BrushPreset {
        name: "Spatter".to_string(),
        size: 30,
        flow: 60,
        spacing: 60,
        scatter: 120,
        ..soft_round.clone()
    };
    vec![soft_round, hard_round, flat, spatter]
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesignerShortcutSettings {
    #[serde(default = "ds_tool_move")]
    pub tool_move: String,
    #[serde(default = "ds_tool_select_rectangle")]
    pub tool_select_rectangle: String,
    #[serde(default)]
    pub tool_select_ellipse: String,
    #[serde(default = "ds_tool_lasso")]
    pub tool_lasso: String,
    #[serde(default)]
    pub tool_polygon_lasso: String,
    #[serde(default)]
    pub tool_magnetic_lasso: String,
    #[serde(default = "ds_tool_magic_wand")]
    pub tool_magic_wand: String,
    #[serde(default)]
    pub tool_quick_select: String,
    #[serde(default = "ds_tool_crop")]
    pub tool_crop: String,
    #[serde(default = "ds_tool_eyedropper")]
    pub tool_eyedropper: String,
    #[serde(default = "ds_tool_brush")]
    pub tool_brush: String,
    #[serde(default = "ds_tool_pencil")]
    pub tool_pencil: String,
    #[serde(default = "ds_tool_stamp")]
    pub tool_stamp: String,
    #[serde(default = "ds_tool_history_brush")]
    pub tool_history_brush: String,
    #[serde(default = "ds_tool_healing_brush")]
    pub tool_healing_brush: String,
    #[serde(default = "ds_tool_eraser")]
    pub tool_eraser: String,
    #[serde(default = "ds_tool_gradient")]
    pub tool_gradient: String,
    #[serde(default = "ds_tool_fill")]
    pub tool_fill: String,
    #[serde(default = "ds_tool_blur")]
    pub tool_blur: String,
    #[serde(default = "ds_tool_sharpen")]
    pub tool_sharpen: String,
    #[serde(default = "ds_tool_dodge")]
    pub tool_dodge: String,
    #[serde(default = "ds_tool_red_eye")]
    pub tool_red_eye: String,
    #[serde(default = "ds_tool_text")]
    pub tool_text: String,
    #[serde(default = "ds_tool_shape_rectangle")]
    pub tool_shape_rectangle: String,
    #[serde(default = "ds_tool_hand")]
    pub tool_hand: String,
    #[serde(default = "ds_tool_zoom")]
    pub tool_zoom: String,
    #[serde(default = "ds_save")]
    pub save: String,
    #[serde(default = "ds_save_as")]
    pub save_as: String,
    #[serde(default = "ds_undo")]
    pub undo: String,
    #[serde(default = "ds_redo")]
    pub redo: String,
    #[serde(default = "ds_select_all")]
    pub select_all: String,
    #[serde(default = "ds_deselect")]
    pub deselect: String,
    #[serde(default = "ds_invert_selection")]
    pub invert_selection: String,
    #[serde(default = "ds_cut")]
    pub cut: String,
    #[serde(default = "ds_copy")]
    pub copy: String,
    #[serde(default = "ds_paste")]
    pub paste: String,
    #[serde(default = "ds_paste_in_place")]
    pub paste_in_place: String,
    #[serde(default = "ds_paste_into")]
    pub paste_into: String,
    #[serde(default = "ds_copy_to_new_layer")]
    pub copy_to_new_layer: String,
    #[serde(default = "ds_cut_to_new_layer")]
    pub cut_to_new_layer: String,
    #[serde(default = "ds_copy_merged")]
    pub copy_merged: String,
    #[serde(default = "ds_delete_selection")]
    pub delete_selection: String,
    #[serde(default = "ds_fill")]
    pub fill: String,
    #[serde(default = "ds_fill_foreground")]
    pub fill_foreground: String,
    #[serde(default = "ds_fill_background")]
    pub fill_background: String,
    #[serde(default = "ds_new_layer")]
    pub new_layer: String,
    #[serde(default = "ds_invert_colors")]
    pub invert_colors: String,
    #[serde(default = "ds_transform")]
    pub transform: String,
    #[serde(default = "ds_transform_again")]
    pub transform_again: String,
    #[serde(default = "ds_transform_warp")]
    pub transform_warp: String,
    #[serde(default = "ds_transform_puppet")]
    pub transform_puppet: String,
    #[serde(default = "ds_content_aware_scale")]
    pub content_aware_scale: String,
    #[serde(default = "ds_swap_colors")]
    pub swap_colors: String,
    #[serde(default = "ds_reset_colors")]
    pub reset_colors: String,
    #[serde(default = "ds_brush_size_increase")]
    pub brush_size_increase: String,
    #[serde(default = "ds_brush_size_decrease")]
    pub brush_size_decrease: String,
    #[serde(default = "ds_brush_hardness_increase")]
    pub brush_hardness_increase: String,
    #[serde(default = "ds_brush_hardness_decrease")]
    pub brush_hardness_decrease: String,
    #[serde(default = "ds_toggle_panels")]
    pub toggle_panels: String,
    #[serde(default = "ds_toggle_fullscreen")]
    pub toggle_fullscreen: String,
    #[serde(default = "ds_toggle_guides")]
    pub toggle_guides: String,
    #[serde(default = "ds_toggle_rulers")]
    pub toggle_rulers: String,
    #[serde(default = "ds_flip_horizontal")]
    pub flip_horizontal: String,
    #[serde(default = "ds_flip_vertical")]
    pub flip_vertical: String,
    #[serde(default = "ds_corrections")]
    pub corrections: String,
    #[serde(default = "ds_zoom_in")]
    pub zoom_in: String,
    #[serde(default = "ds_zoom_out")]
    pub zoom_out: String,
    #[serde(default = "ds_fit_to_window")]
    pub fit_to_window: String,
    #[serde(default = "ds_zoom_actual")]
    pub zoom_actual: String,
    #[serde(default = "ds_rotate_view")]
    pub rotate_view: String,
    #[serde(default = "ds_mirror_view")]
    pub mirror_view: String,
    #[serde(default = "ds_wrap_around")]
    pub wrap_around: String,
    #[serde(default = "ds_image_size")]
    pub image_size: String,
    #[serde(default = "ds_canvas_size")]
    pub canvas_size: String,
    #[serde(default = "ds_levels")]
    pub levels: String,
    #[serde(default = "ds_curves")]
    pub curves: String,
    #[serde(default = "ds_color_balance")]
    pub color_balance: String,
    #[serde(default = "ds_desaturate")]
    pub desaturate: String,
    #[serde(default = "ds_black_white")]
    pub black_white: String,
    #[serde(default = "ds_group_layers")]
    pub group_layers: String,
    #[serde(default = "ds_ungroup_layers")]
    pub ungroup_layers: String,
    #[serde(default = "ds_merge_down")]
    pub merge_down: String,
    #[serde(default = "ds_merge_visible")]
    pub merge_visible: String,
    #[serde(default = "ds_stamp_visible")]
    pub stamp_visible: String,
    #[serde(default = "ds_select_layer_above")]
    pub select_layer_above: String,
    #[serde(default = "ds_select_layer_below")]
    pub select_layer_below: String,
    #[serde(default = "ds_add_layer_above_to_selection")]
    pub add_layer_above_to_selection: String,
    #[serde(default = "ds_add_layer_below_to_selection")]
    pub add_layer_below_to_selection: String,
    #[serde(default = "ds_move_layer_up")]
    pub move_layer_up: String,
    #[serde(default = "ds_move_layer_down")]
    pub move_layer_down: String,
    #[serde(default = "ds_move_layer_to_top")]
    pub move_layer_to_top: String,
    #[serde(default = "ds_move_layer_to_bottom")]
    pub move_layer_to_bottom: String,
    #[serde(default = "ds_quick_mask")]
    pub quick_mask: String,
    #[serde(default = "ds_refine_edge")]
    pub refine_edge: String,
}

fn ds_tool_move() -> String {
    "V".to_string()
}
fn ds_tool_select_rectangle() -> String {
    "M".to_string()
}
fn ds_tool_lasso() -> String {
    "L".to_string()
}
fn ds_tool_magic_wand() -> String {
    "W".to_string()
}
fn ds_tool_crop() -> String {
    "C".to_string()
}
fn ds_tool_eyedropper() -> String {
    "I".to_string()
}
fn ds_tool_brush() -> String {
    "B".to_string()
}
fn ds_tool_pencil() -> String {
    "P".to_string()
}
fn ds_tool_stamp() -> String {
    "S".to_string()
}
fn ds_tool_history_brush() -> String {
    "Y".to_string()
}
fn ds_tool_healing_brush() -> String {
    "J".to_string()
}
fn ds_tool_eraser() -> String {
    "E".to_string()
}
fn ds_tool_gradient() -> String {
    "G".to_string()
}
fn ds_tool_fill() -> String {
    "K".to_string()
}
/// Unbound, as in Photoshop: R is taken by view rotation.
fn ds_tool_blur() -> String {
    String::new()
}
fn ds_tool_sharpen() -> String {
    "N".to_string()
}
fn ds_tool_dodge() -> String {
    "O".to_string()
}
fn ds_tool_red_eye() -> String {
    "Shift+J".to_string()
}
fn ds_tool_text() -> String {
    "T".to_string()
}
fn ds_tool_shape_rectangle() -> String {
    "U".to_string()
}
fn ds_tool_hand() -> String {
    "H".to_string()
}
fn ds_tool_zoom() -> String {
    "Z".to_string()
}
fn ds_save() -> String {
    "Ctrl+S".to_string()
}
fn ds_save_as() -> String {
    "Ctrl+Shift+S".to_string()
}
fn ds_undo() -> String {
    "Ctrl+Z".to_string()
}
fn ds_redo() -> String {
    "Ctrl+Shift+Z".to_string()
}
fn ds_select_all() -> String {
    "Ctrl+A".to_string()
}
fn ds_deselect() -> String {
    "Ctrl+D".to_string()
}
fn ds_invert_selection() -> String {
    "Ctrl+Shift+I".to_string()
}
fn ds_cut() -> String {
    "Ctrl+X".to_string()
}
fn ds_copy() -> String {
    "Ctrl+C".to_string()
}
fn ds_paste() -> String {
    "Ctrl+V".to_string()
}
fn ds_paste_in_place() -> String {
    "Ctrl+Shift+V".to_string()
}
fn ds_paste_into() -> String {
    "Ctrl+Alt+Shift+V".to_string()
}
fn ds_copy_to_new_layer() -> String {
    "Ctrl+J".to_string()
}
fn ds_cut_to_new_layer() -> String {
    "Ctrl+Shift+J".to_string()
}
fn ds_copy_merged() -> String {
    "Ctrl+Shift+C".to_string()
}
fn ds_delete_selection() -> String {
    "Delete".to_string()
}
fn ds_fill() -> String {
    "Shift+F5".to_string()
}
fn ds_fill_foreground() -> String {
    "Alt+Backspace".to_string()
}
fn ds_fill_background() -> String {
    "Ctrl+Backspace".to_string()
}
fn ds_new_layer() -> String {
    "Ctrl+Shift+N".to_string()
}
fn ds_invert_colors() -> String {
    "Ctrl+I".to_string()
}
fn ds_transform() -> String {
    "Ctrl+T".to_string()
}
fn ds_transform_again() -> String {
    "Ctrl+Shift+T".to_string()
}
/// Unbound, as in Photoshop: warp has no shortcut.
fn ds_transform_warp() -> String {
    String::new()
}
/// Unbound, as in Photoshop: puppet warp has no shortcut.
fn ds_transform_puppet() -> String {
    String::new()
}
fn ds_content_aware_scale() -> String {
    "Ctrl+Alt+Shift+C".to_string()
}
fn ds_swap_colors() -> String {
    "X".to_string()
}
fn ds_reset_colors() -> String {
    "D".to_string()
}
fn ds_brush_size_increase() -> String {
    "BracketRight".to_string()
}
fn ds_brush_size_decrease() -> String {
    "BracketLeft".to_string()
}
fn ds_brush_hardness_increase() -> String {
    "Shift+BracketRight".to_string()
}
fn ds_brush_hardness_decrease() -> String {
    "Shift+BracketLeft".to_string()
}
fn ds_toggle_panels() -> String {
    "Tab".to_string()
}
fn ds_toggle_fullscreen() -> String {
    "F".to_string()
}
fn ds_toggle_guides() -> String {
    "Ctrl+Semicolon".to_string()
}
fn ds_toggle_rulers() -> String {
    "Ctrl+Shift+Semicolon".to_string()
}
fn ds_flip_horizontal() -> String {
    "Shift+H".to_string()
}
fn ds_flip_vertical() -> String {
    "Shift+V".to_string()
}
fn ds_corrections() -> String {
    "Ctrl+U".to_string()
}
fn ds_zoom_in() -> String {
    "Ctrl+Equal".to_string()
}
fn ds_zoom_out() -> String {
    "Ctrl+Minus".to_string()
}
fn ds_fit_to_window() -> String {
    "Ctrl+0".to_string()
}
fn ds_zoom_actual() -> String {
    "Ctrl+1".to_string()
}
/// Shares `R` with blur: rotation is hold and drag, blur is a press.
fn ds_rotate_view() -> String {
    "R".to_string()
}
/// Krita's letter (`M`) with Alt: plain `M` is the rectangular marquee and `Shift+M` cycles it.
fn ds_mirror_view() -> String {
    "Alt+M".to_string()
}
/// Krita's letter (`W`) with Alt: plain `W` is the magic wand and `Shift+W` cycles it.
fn ds_wrap_around() -> String {
    "Alt+W".to_string()
}
fn ds_image_size() -> String {
    "Ctrl+Alt+I".to_string()
}
fn ds_canvas_size() -> String {
    "Ctrl+Alt+C".to_string()
}
fn ds_levels() -> String {
    "Ctrl+L".to_string()
}
fn ds_curves() -> String {
    "Ctrl+M".to_string()
}
fn ds_color_balance() -> String {
    "Ctrl+B".to_string()
}
fn ds_desaturate() -> String {
    "Ctrl+Shift+U".to_string()
}
fn ds_black_white() -> String {
    "Ctrl+Alt+Shift+B".to_string()
}
fn ds_group_layers() -> String {
    "Ctrl+G".to_string()
}
fn ds_ungroup_layers() -> String {
    "Ctrl+Shift+G".to_string()
}
fn ds_merge_down() -> String {
    "Ctrl+E".to_string()
}
fn ds_merge_visible() -> String {
    "Ctrl+Shift+E".to_string()
}
fn ds_stamp_visible() -> String {
    "Ctrl+Alt+Shift+E".to_string()
}
fn ds_select_layer_above() -> String {
    "Alt+BracketRight".to_string()
}
fn ds_select_layer_below() -> String {
    "Alt+BracketLeft".to_string()
}
fn ds_add_layer_above_to_selection() -> String {
    "Alt+Shift+BracketRight".to_string()
}
fn ds_add_layer_below_to_selection() -> String {
    "Alt+Shift+BracketLeft".to_string()
}
fn ds_move_layer_up() -> String {
    "Ctrl+BracketRight".to_string()
}
fn ds_move_layer_down() -> String {
    "Ctrl+BracketLeft".to_string()
}
fn ds_move_layer_to_top() -> String {
    "Ctrl+Shift+BracketRight".to_string()
}
fn ds_move_layer_to_bottom() -> String {
    "Ctrl+Shift+BracketLeft".to_string()
}
fn ds_quick_mask() -> String {
    "Q".to_string()
}
fn ds_refine_edge() -> String {
    "Ctrl+Alt+R".to_string()
}

impl Default for DesignerShortcutSettings {
    fn default() -> Self {
        Self {
            tool_move: ds_tool_move(),
            tool_select_rectangle: ds_tool_select_rectangle(),
            tool_select_ellipse: String::new(),
            tool_lasso: ds_tool_lasso(),
            tool_polygon_lasso: String::new(),
            tool_magnetic_lasso: String::new(),
            tool_magic_wand: ds_tool_magic_wand(),
            tool_quick_select: String::new(),
            tool_crop: ds_tool_crop(),
            tool_eyedropper: ds_tool_eyedropper(),
            tool_brush: ds_tool_brush(),
            tool_pencil: ds_tool_pencil(),
            tool_stamp: ds_tool_stamp(),
            tool_history_brush: ds_tool_history_brush(),
            tool_healing_brush: ds_tool_healing_brush(),
            tool_eraser: ds_tool_eraser(),
            tool_gradient: ds_tool_gradient(),
            tool_fill: ds_tool_fill(),
            tool_blur: ds_tool_blur(),
            tool_sharpen: ds_tool_sharpen(),
            tool_dodge: ds_tool_dodge(),
            tool_red_eye: ds_tool_red_eye(),
            tool_text: ds_tool_text(),
            tool_shape_rectangle: ds_tool_shape_rectangle(),
            tool_hand: ds_tool_hand(),
            tool_zoom: ds_tool_zoom(),
            save: ds_save(),
            save_as: ds_save_as(),
            undo: ds_undo(),
            redo: ds_redo(),
            select_all: ds_select_all(),
            deselect: ds_deselect(),
            invert_selection: ds_invert_selection(),
            cut: ds_cut(),
            copy: ds_copy(),
            paste: ds_paste(),
            paste_in_place: ds_paste_in_place(),
            paste_into: ds_paste_into(),
            copy_to_new_layer: ds_copy_to_new_layer(),
            cut_to_new_layer: ds_cut_to_new_layer(),
            copy_merged: ds_copy_merged(),
            delete_selection: ds_delete_selection(),
            fill: ds_fill(),
            fill_foreground: ds_fill_foreground(),
            fill_background: ds_fill_background(),
            new_layer: ds_new_layer(),
            invert_colors: ds_invert_colors(),
            transform: ds_transform(),
            transform_again: ds_transform_again(),
            transform_warp: ds_transform_warp(),
            transform_puppet: ds_transform_puppet(),
            content_aware_scale: ds_content_aware_scale(),
            swap_colors: ds_swap_colors(),
            reset_colors: ds_reset_colors(),
            brush_size_increase: ds_brush_size_increase(),
            brush_size_decrease: ds_brush_size_decrease(),
            brush_hardness_increase: ds_brush_hardness_increase(),
            brush_hardness_decrease: ds_brush_hardness_decrease(),
            toggle_panels: ds_toggle_panels(),
            toggle_fullscreen: ds_toggle_fullscreen(),
            toggle_guides: ds_toggle_guides(),
            toggle_rulers: ds_toggle_rulers(),
            flip_horizontal: ds_flip_horizontal(),
            flip_vertical: ds_flip_vertical(),
            corrections: ds_corrections(),
            zoom_in: ds_zoom_in(),
            zoom_out: ds_zoom_out(),
            fit_to_window: ds_fit_to_window(),
            zoom_actual: ds_zoom_actual(),
            rotate_view: ds_rotate_view(),
            mirror_view: ds_mirror_view(),
            wrap_around: ds_wrap_around(),
            image_size: ds_image_size(),
            canvas_size: ds_canvas_size(),
            levels: ds_levels(),
            curves: ds_curves(),
            color_balance: ds_color_balance(),
            desaturate: ds_desaturate(),
            black_white: ds_black_white(),
            group_layers: ds_group_layers(),
            ungroup_layers: ds_ungroup_layers(),
            merge_down: ds_merge_down(),
            merge_visible: ds_merge_visible(),
            stamp_visible: ds_stamp_visible(),
            select_layer_above: ds_select_layer_above(),
            select_layer_below: ds_select_layer_below(),
            add_layer_above_to_selection: ds_add_layer_above_to_selection(),
            add_layer_below_to_selection: ds_add_layer_below_to_selection(),
            move_layer_up: ds_move_layer_up(),
            move_layer_down: ds_move_layer_down(),
            move_layer_to_top: ds_move_layer_to_top(),
            move_layer_to_bottom: ds_move_layer_to_bottom(),
            quick_mask: ds_quick_mask(),
            refine_edge: ds_refine_edge(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesignerSettings {
    #[serde(default = "default_brush_size")]
    pub default_brush_size: u32,
    #[serde(default = "default_brush_hardness")]
    pub default_brush_hardness: u32,
    #[serde(default = "default_brush_opacity")]
    pub default_brush_opacity: u32,
    #[serde(default = "default_brush_flow")]
    pub default_brush_flow: u32,
    #[serde(default = "default_brush_size_step")]
    pub brush_size_step: u32,
    #[serde(default)]
    pub brush_smoothing: u32,
    #[serde(default)]
    pub quick_shape: bool,
    #[serde(default = "default_true")]
    pub show_tool_options: bool,
    #[serde(default = "default_foreground_color")]
    pub foreground_color: String,
    #[serde(default = "default_background_color")]
    pub background_color: String,
    #[serde(default)]
    pub grid_visible: bool,
    #[serde(default)]
    pub snap_to_grid: bool,
    #[serde(default = "default_true")]
    pub smart_guides: bool,
    #[serde(default = "default_true")]
    pub snap_to_assistants: bool,
    #[serde(default)]
    pub grid_isometric: bool,
    #[serde(default)]
    pub perspective_grid: bool,
    #[serde(default = "default_grid_size")]
    pub grid_size: u32,
    #[serde(default = "default_history_limit")]
    pub history_limit: u32,
    #[serde(default = "default_history_memory_limit")]
    pub history_memory_limit_mb: u32,
    #[serde(default)]
    pub canvas_background: DesignerCanvasBackground,
    #[serde(default = "default_100")]
    pub canvas_background_opacity: u32,
    #[serde(default = "default_workspace_color")]
    pub workspace_color: String,
    #[serde(default = "default_100")]
    pub workspace_opacity: u32,
    #[serde(default = "default_panel_opacity")]
    pub panel_opacity: u32,
    #[serde(default)]
    pub panel_positions: DesignerPanelPositions,
    #[serde(default = "default_right_panel_width")]
    pub right_panel_width: u32,
    #[serde(default)]
    pub right_panel_layout: Vec<DesignerPanelGroupLayout>,
    /// Flatten layers for the screen on the GPU (WebGL2). Files, export and history always
    /// flatten on the CPU, and without a GPU the screen does too.
    #[serde(default = "default_true")]
    pub gpu_acceleration: bool,
    /// Video memory the GPU flatten may use, in MB. WebGL does not report the amount, and
    /// exceeding it loses the context.
    #[serde(default = "default_gpu_memory_limit")]
    pub gpu_memory_limit_mb: u32,
    #[serde(default)]
    pub auto_hide_left_panel: bool,
    #[serde(default)]
    pub auto_hide_right_panel: bool,
    #[serde(default = "default_auto_hide_delay")]
    pub auto_hide_delay: u32,
    #[serde(default)]
    pub show_rulers_default: bool,
    #[serde(default)]
    pub show_guides_default: bool,
    #[serde(default = "default_zoom_speed")]
    pub zoom_speed: f64,
    #[serde(default = "default_true")]
    pub ctrl_wheel_zoom: bool,
    /// "Place file" inserts the image as a smart object rather than a raster layer.
    #[serde(default = "default_true")]
    pub place_as_smart_object: bool,
    /// Export keeps the source's capture coordinates. Off by default, since exports are made to
    /// share a copy.
    #[serde(default)]
    pub keep_gps_on_export: bool,
    /// Export keeps place names: city, country, location and the IPTC shown location. Off by
    /// default for the same reason as coordinates.
    #[serde(default)]
    pub keep_place_names_on_export: bool,
    #[serde(default)]
    pub snap_to_pixels: bool,
    #[serde(default = "default_zoom_speed")]
    pub marching_ants_speed: f64,
    #[serde(default = "default_true")]
    pub autosave_enabled: bool,
    #[serde(default = "default_autosave_interval")]
    pub autosave_interval_sec: u32,
    #[serde(default = "default_brush_presets")]
    pub brush_presets: Vec<BrushPreset>,
    /// Swatches of the Libraries tab as `#rrggbb` in user order.
    #[serde(default)]
    pub swatches: Vec<String>,
    /// Layer styles section of the Libraries tab.
    #[serde(default)]
    pub library_styles: Vec<DesignerLibraryStyle>,
    /// Sets of the Actions panel.
    #[serde(default)]
    pub action_sets: Vec<DesignerActionSet>,
    #[serde(default)]
    pub shortcuts: DesignerShortcutSettings,
}

fn default_brush_size() -> u32 {
    20
}
fn default_brush_hardness() -> u32 {
    100
}
fn default_brush_opacity() -> u32 {
    100
}
fn default_brush_flow() -> u32 {
    100
}
fn default_brush_size_step() -> u32 {
    1
}
fn default_foreground_color() -> String {
    "#000000".to_string()
}
fn default_background_color() -> String {
    "#FFFFFF".to_string()
}
fn default_grid_size() -> u32 {
    16
}
fn default_history_limit() -> u32 {
    50
}
fn default_history_memory_limit() -> u32 {
    500
}
fn default_gpu_memory_limit() -> u32 {
    2048
}
fn default_100() -> u32 {
    100
}
fn default_workspace_color() -> String {
    "#000000".to_string()
}
fn default_auto_hide_delay() -> u32 {
    300
}
fn default_panel_opacity() -> u32 {
    92
}
fn default_right_panel_width() -> u32 {
    270
}

/// Position of a floating designer panel as a fraction of its travel (window size minus panel
/// size) per axis, 0 at the left or top. Values outside 0…1 are legacy pixels, ignored.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct DesignerPanelPoint {
    pub x: f64,
    pub y: f64,
}

/// Tab group of the designer right panel; the frontend validates the tab set.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DesignerPanelGroupLayout {
    pub tabs: Vec<String>,
    pub active: String,
    pub flex: f64,
}

/// Layer style from the designer library, stored as opaque JSON: the frontend owns its sections,
/// and a typed model here would silently drop sections added in a newer version.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DesignerLibraryStyle {
    pub id: String,
    pub name: String,
    pub style: serde_json::Value,
}

/// Set of recorded designer actions.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DesignerActionSet {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub actions: Vec<DesignerAction>,
}

/// Recorded action. Steps are opaque JSON, as the style in [`DesignerLibraryStyle`].
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DesignerAction {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub steps: Vec<serde_json::Value>,
}

/// `None` means the panel is at its default position.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct DesignerPanelPositions {
    #[serde(default)]
    pub toolbar: Option<DesignerPanelPoint>,
    #[serde(default)]
    pub options: Option<DesignerPanelPoint>,
}
fn default_zoom_speed() -> f64 {
    1.0
}
/// One minute between drafts; more often stalls noticeably on a 24 MP document, less often risks
/// too much lost work after a crash.
fn default_autosave_interval() -> u32 {
    60
}

impl Default for DesignerSettings {
    fn default() -> Self {
        Self {
            default_brush_size: 20,
            default_brush_hardness: 100,
            default_brush_opacity: 100,
            default_brush_flow: 100,
            brush_size_step: default_brush_size_step(),
            brush_smoothing: 0,
            quick_shape: false,
            show_tool_options: true,
            foreground_color: "#000000".to_string(),
            background_color: "#FFFFFF".to_string(),
            grid_visible: false,
            snap_to_grid: false,
            smart_guides: true,
            snap_to_assistants: true,
            grid_isometric: false,
            perspective_grid: false,
            grid_size: 16,
            history_limit: 50,
            history_memory_limit_mb: 500,
            canvas_background: DesignerCanvasBackground::default(),
            canvas_background_opacity: 100,
            workspace_color: default_workspace_color(),
            workspace_opacity: 100,
            panel_opacity: 92,
            panel_positions: DesignerPanelPositions::default(),
            right_panel_width: 270,
            right_panel_layout: Vec::new(),
            gpu_acceleration: true,
            gpu_memory_limit_mb: default_gpu_memory_limit(),
            auto_hide_left_panel: false,
            auto_hide_right_panel: false,
            auto_hide_delay: 300,
            show_rulers_default: false,
            show_guides_default: false,
            zoom_speed: 1.0,
            ctrl_wheel_zoom: true,
            place_as_smart_object: true,
            keep_gps_on_export: false,
            keep_place_names_on_export: false,
            snap_to_pixels: false,
            marching_ants_speed: 1.0,
            autosave_enabled: true,
            autosave_interval_sec: 60,
            brush_presets: default_brush_presets(),
            swatches: Vec::new(),
            library_styles: Vec::new(),
            action_sets: Vec::new(),
            shortcuts: DesignerShortcutSettings::default(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrashSettings {
    #[serde(default = "default_trash_max_items")]
    pub max_items: u32,
}

fn default_trash_max_items() -> u32 {
    3
}

impl Default for TrashSettings {
    fn default() -> Self {
        Self { max_items: 3 }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[derive(Default)]
pub enum DuplicateHashMethod {
    Exact,
    Perceptual,
    #[default]
    #[serde(other)]
    Both,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateSettings {
    #[serde(default)]
    pub hash_method: DuplicateHashMethod,
    #[serde(default = "default_similarity_threshold")]
    pub similarity_threshold: u32,
    #[serde(default)]
    pub include_subfolders: bool,
    #[serde(default = "default_min_file_size")]
    pub min_file_size: u64,
}

fn default_similarity_threshold() -> u32 {
    90
}

fn default_min_file_size() -> u64 {
    1024
}

impl Default for DuplicateSettings {
    fn default() -> Self {
        Self {
            hash_method: DuplicateHashMethod::Both,
            similarity_threshold: 90,
            include_subfolders: false,
            min_file_size: 1024,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub enum BackgroundRemovalProvider {
    #[serde(rename = "remove-bg")]
    RemoveBg,
    #[serde(rename = "carve-photos")]
    CarvePhotos,
    #[serde(rename = "local")]
    #[default]
    #[serde(other)]
    Local,
}

/// An unknown id is an error, so a command never runs a different model than requested. Saved
/// settings fall back to the default through [`local_model_or_default`].
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub enum LocalModelType {
    /// The `rmbg-2.0` alias is accepted for saved settings: RMBG 2.0 has a non-commercial
    /// license, while BiRefNet is the same network under MIT.
    #[serde(rename = "birefnet", alias = "rmbg-2.0")]
    BiRefNet,
    #[serde(rename = "u2net")]
    U2Net,
    #[serde(rename = "u2net-lite")]
    U2NetLite,
    #[serde(rename = "isnet")]
    ISNet,
    #[serde(rename = "custom")]
    Custom,
    #[serde(rename = "rmbg-1.4")]
    #[default]
    Rmbg14,
}

/// A model id from another build keeps the rest of the settings readable.
fn local_model_or_default<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<LocalModelType, D::Error> {
    let value = serde_json::Value::deserialize(deserializer)?;
    Ok(LocalModelType::deserialize(value).unwrap_or_default())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[derive(Default)]
pub enum InferenceDevice {
    Gpu,
    Cpu,
    #[default]
    #[serde(other)]
    Auto,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundRemovalSettings {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub provider: BackgroundRemovalProvider,
    #[serde(default, deserialize_with = "local_model_or_default")]
    pub local_model: LocalModelType,
    #[serde(default)]
    pub custom_model_path: Option<String>,
    #[serde(default)]
    pub models_directory: Option<String>,
    #[serde(default)]
    pub device: InferenceDevice,
    #[serde(default)]
    pub downloaded_models: Vec<String>,
    #[serde(default)]
    pub remove_bg_api_key: Option<String>,
    #[serde(default)]
    pub carve_photos_api_key: Option<String>,
}

impl Default for BackgroundRemovalSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            provider: BackgroundRemovalProvider::Local,
            local_model: LocalModelType::Rmbg14,
            custom_model_path: None,
            models_directory: None,
            device: InferenceDevice::Auto,
            downloaded_models: Vec::new(),
            remove_bg_api_key: None,
            carve_photos_api_key: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConvertSettings {
    #[serde(default = "default_jpeg_quality")]
    pub jpeg_quality: u8,
    #[serde(default = "default_webp_quality")]
    pub webp_quality: u8,
    #[serde(default = "default_png_compression")]
    pub png_compression: u8,
    #[serde(default = "default_convert_background_color")]
    pub default_background_color: String,
    #[serde(default)]
    pub last_format: String,
    #[serde(default = "default_svg_export_width")]
    pub svg_export_width: u32,
    #[serde(default = "default_svg_export_height")]
    pub svg_export_height: u32,
    #[serde(default = "default_true")]
    pub svg_maintain_aspect: bool,
}

fn default_jpeg_quality() -> u8 {
    95
}

fn default_webp_quality() -> u8 {
    80
}

fn default_png_compression() -> u8 {
    6
}

fn default_convert_background_color() -> String {
    "#FFFFFF".to_string()
}

fn default_svg_export_width() -> u32 {
    1024
}

fn default_svg_export_height() -> u32 {
    1024
}

impl Default for ConvertSettings {
    fn default() -> Self {
        Self {
            jpeg_quality: 95,
            webp_quality: 80,
            png_compression: 6,
            default_background_color: "#FFFFFF".to_string(),
            last_format: String::new(),
            svg_export_width: 1024,
            svg_export_height: 1024,
            svg_maintain_aspect: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GallerySettings {
    #[serde(default = "default_gallery_scale")]
    pub scale: u32,
    #[serde(default = "default_gallery_min_column_width")]
    pub min_column_width: u32,
    #[serde(default = "default_gallery_gap")]
    pub gap: u32,
    #[serde(default = "default_gallery_background_opacity")]
    pub background_opacity: u32,
    #[serde(default = "default_gallery_border_radius")]
    pub border_radius: i32,
    #[serde(default = "default_gallery_border_width")]
    pub border_width: u32,
    /// Header bars above groups. Grouping itself is set in [`BehaviorSettings::group_by`] and
    /// shows only through file order without headers, so they are on by default.
    #[serde(default = "default_true")]
    pub show_group_headers: bool,
}

impl Default for GallerySettings {
    fn default() -> Self {
        Self {
            scale: 100,
            min_column_width: 200,
            gap: 8,
            background_opacity: 85,
            border_radius: -1,
            border_width: 2,
            show_group_headers: true,
        }
    }
}

fn default_gallery_scale() -> u32 {
    100
}

fn default_gallery_min_column_width() -> u32 {
    200
}

fn default_gallery_gap() -> u32 {
    8
}

fn default_gallery_background_opacity() -> u32 {
    85
}

fn default_gallery_border_radius() -> i32 {
    -1
}

fn default_gallery_border_width() -> u32 {
    2
}

fn default_magnifier_key() -> String {
    "Z".to_string()
}

fn default_magnifier_zoom() -> f32 {
    2.0
}

fn default_magnifier_size() -> u32 {
    200
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BehaviorSettings {
    #[serde(default)]
    pub wheel_mode: WheelMode,
    #[serde(default = "default_true")]
    pub loop_gallery: bool,
    #[serde(default)]
    pub sort_by: SortBy,
    #[serde(default)]
    pub sort_order: SortOrder,
    #[serde(default)]
    pub group_by: GroupBy,
    #[serde(default = "default_group_order")]
    pub group_order: SortOrder,
    #[serde(default = "default_true")]
    pub ctrl_wheel_toggle: bool,
    /// Page frames by dragging outside the image. Dragging the image itself pans while it can
    /// still move.
    #[serde(default)]
    pub swipe_navigation: bool,
    /// Reverses the gesture direction. By default frames follow the hand: dragging right brings
    /// the previous one.
    #[serde(default)]
    pub swipe_navigation_invert: bool,
    #[serde(default)]
    pub zoom_on_navigate: ZoomOnNavigate,
    #[serde(default)]
    pub thumbnail_interaction: ThumbnailInteractionMode,
    #[serde(default)]
    pub hide_on_focus_loss: HideOnFocusLoss,
    #[serde(default)]
    pub anonymize_copy_name: bool,
    #[serde(default)]
    pub copy_format: CopyFormat,
    /// Lossy quality of [`CopyFormat::Webp`]; 100 means lossless.
    #[serde(default = "default_copy_webp_quality")]
    pub copy_webp_quality: u8,
    /// Extensions [`CopyFormat::Webp`] converts; the settings group them by [`COPY_WEBP_GROUPS`].
    #[serde(default = "default_copy_webp_formats")]
    pub copy_webp_formats: Vec<String>,
    /// Keeps the original when WebP comes out no smaller.
    #[serde(default = "default_true")]
    pub copy_webp_only_smaller: bool,
    /// Shows extensions one by one instead of groups.
    #[serde(default)]
    pub copy_webp_advanced: bool,
    /// A cut also lists the image's XMP sidecars, so Explorer moves them along.
    #[serde(default = "default_true")]
    pub cut_with_sidecars: bool,
    #[serde(default = "default_true")]
    pub show_ratings: bool,
    #[serde(default = "default_true")]
    pub show_labels: bool,
    /// Check for updates on startup: one request to the release manifest. A build without an
    /// embedded signing key never checks, whatever this flag says.
    #[serde(default = "default_true")]
    pub check_updates_on_startup: bool,
}

impl Default for BehaviorSettings {
    fn default() -> Self {
        Self {
            wheel_mode: WheelMode::Zoom,
            loop_gallery: true,
            sort_by: SortBy::Name,
            sort_order: SortOrder::Asc,
            group_by: GroupBy::None,
            group_order: SortOrder::Desc,
            ctrl_wheel_toggle: true,
            swipe_navigation: false,
            swipe_navigation_invert: false,
            zoom_on_navigate: ZoomOnNavigate::Fit,
            thumbnail_interaction: ThumbnailInteractionMode::Navigate,
            hide_on_focus_loss: HideOnFocusLoss::Yes,
            anonymize_copy_name: false,
            copy_format: CopyFormat::Original,
            copy_webp_quality: default_copy_webp_quality(),
            copy_webp_formats: default_copy_webp_formats(),
            copy_webp_only_smaller: true,
            copy_webp_advanced: false,
            cut_with_sidecars: true,
            show_ratings: true,
            show_labels: true,
            check_updates_on_startup: true,
        }
    }
}

fn default_group_order() -> SortOrder {
    SortOrder::Desc
}

fn default_copy_webp_quality() -> u8 {
    90
}

fn default_copy_webp_formats() -> Vec<String> {
    COPY_WEBP_GROUPS
        .iter()
        .filter(|group| group.default_on)
        .flat_map(|group| group.extensions.iter().map(|ext| (*ext).to_string()))
        .collect()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SlideshowSettings {
    #[serde(default = "default_interval")]
    pub interval: u32,
    #[serde(default)]
    pub transition: SlideshowTransition,
    #[serde(default = "default_true")]
    pub loop_slideshow: bool,
    #[serde(default)]
    pub shuffle: bool,
}

impl Default for SlideshowSettings {
    fn default() -> Self {
        Self {
            interval: 5000,
            transition: SlideshowTransition::Fade,
            loop_slideshow: true,
            shuffle: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[derive(Default)]
pub enum ToolbarPosition {
    Top,
    #[default]
    #[serde(other)]
    Bottom,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolbarItemConfig {
    pub id: String,
    #[serde(default = "default_true")]
    pub visible: bool,
    /// Own weight for collapsing the toolbar in a narrow window; `None` uses the action's default
    /// weight, which only the frontend knows.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority: Option<u8>,
}

impl ToolbarItemConfig {
    fn shown(id: &str) -> Self {
        Self {
            id: id.to_string(),
            visible: true,
            priority: None,
        }
    }
}

fn shown_items(ids: &[&str]) -> Vec<ToolbarItemConfig> {
    ids.iter().map(|id| ToolbarItemConfig::shown(id)).collect()
}

/// Bottom toolbar layout. The default must match `defaultSettings.toolbar` in the frontend, since
/// a clean install gets its settings from here.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolbarSettings {
    #[serde(default = "default_toolbar_left")]
    pub left: Vec<ToolbarItemConfig>,
    #[serde(default = "default_toolbar_center")]
    pub center: Vec<ToolbarItemConfig>,
    #[serde(default = "default_toolbar_right")]
    pub right: Vec<ToolbarItemConfig>,
    #[serde(default = "default_toolbar_icon_size")]
    pub icon_size: u32,
    #[serde(default = "default_toolbar_gap")]
    pub gap: u32,
    #[serde(default)]
    pub hide_disabled: bool,
    #[serde(default)]
    pub position: ToolbarPosition,
    #[serde(default)]
    pub auto_hide: bool,
}

fn default_toolbar_left() -> Vec<ToolbarItemConfig> {
    shown_items(&[
        "settings",
        "changeFolder",
        "separator:1",
        "gallery",
        "sort",
        "separator:2",
        "toggleThumbnails",
        "info",
        "magnifier",
        "colorPicker",
    ])
}

fn default_toolbar_center() -> Vec<ToolbarItemConfig> {
    shown_items(&[
        "rotateLeft",
        "rotateRight",
        "separator:3",
        "flipHorizontal",
        "flipVertical",
        "separator:4",
        "crop",
        "separator:5",
        "convert",
        "resize",
        "print",
        "separator:6",
        "designer",
    ])
}

fn default_toolbar_right() -> Vec<ToolbarItemConfig> {
    shown_items(&["zoomValue", "zoomOut", "zoomSlider", "zoomIn", "zoomReset"])
}

fn default_toolbar_icon_size() -> u32 {
    18
}

fn default_toolbar_gap() -> u32 {
    4
}

impl Default for ToolbarSettings {
    fn default() -> Self {
        Self {
            left: default_toolbar_left(),
            center: default_toolbar_center(),
            right: default_toolbar_right(),
            icon_size: default_toolbar_icon_size(),
            gap: default_toolbar_gap(),
            hide_disabled: false,
            position: ToolbarPosition::Bottom,
            auto_hide: false,
        }
    }
}

/// A keyword the user has saved in captions.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeywordUse {
    pub word: String,
    /// Number of saves that contained it.
    pub uses: u32,
    /// Last save, seconds since the epoch.
    pub last_used: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    #[serde(default = "default_version")]
    pub version: String,
    #[serde(default)]
    pub appearance: AppearanceSettings,
    #[serde(default)]
    pub window: WindowSettings,
    #[serde(default)]
    pub behavior: BehaviorSettings,
    #[serde(default)]
    pub slideshow: SlideshowSettings,
    #[serde(default = "default_shortcuts")]
    pub shortcuts: HashMap<String, String>,
    #[serde(default)]
    pub recent_folders: Vec<String>,
    /// Keyword suggestion dictionary, owned entirely by the frontend like the folder history; it
    /// rewrites the file itself.
    #[serde(default)]
    pub keyword_dictionary: Vec<KeywordUse>,
    /// Recent destinations of "Copy to…" and "Move to…"; separate from the opened folders in
    /// [`AppSettings::recent_folders`].
    #[serde(default)]
    pub recent_destinations: Vec<String>,
    #[serde(default)]
    pub magnifier: MagnifierSettings,
    #[serde(default)]
    pub color_picker: ColorPickerSettings,
    #[serde(default)]
    pub crop: CropSettings,
    #[serde(default)]
    pub gallery: GallerySettings,
    #[serde(default)]
    pub view_mode: ViewMode,
    #[serde(default)]
    pub mini_map: MiniMapSettings,
    #[serde(default)]
    pub trash: TrashSettings,
    #[serde(default)]
    pub duplicates: DuplicateSettings,
    #[serde(default)]
    pub convert: ConvertSettings,
    #[serde(default)]
    pub background_removal: BackgroundRemovalSettings,
    #[serde(default)]
    pub designer: DesignerSettings,
    #[serde(default)]
    pub toolbar: ToolbarSettings,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            version: SETTINGS_REVISION.to_string(),
            appearance: AppearanceSettings::default(),
            window: WindowSettings::default(),
            behavior: BehaviorSettings::default(),
            slideshow: SlideshowSettings::default(),
            shortcuts: default_shortcuts(),
            recent_folders: Vec::new(),
            keyword_dictionary: Vec::new(),
            recent_destinations: Vec::new(),
            magnifier: MagnifierSettings::default(),
            color_picker: ColorPickerSettings::default(),
            crop: CropSettings::default(),
            gallery: GallerySettings::default(),
            view_mode: ViewMode::default(),
            mini_map: MiniMapSettings::default(),
            trash: TrashSettings::default(),
            duplicates: DuplicateSettings::default(),
            convert: ConvertSettings::default(),
            background_removal: BackgroundRemovalSettings::default(),
            designer: DesignerSettings::default(),
            toolbar: ToolbarSettings::default(),
        }
    }
}

fn default_true() -> bool {
    true
}

fn default_language() -> String {
    "system".to_string()
}

fn default_thumbnail_size() -> u32 {
    50
}

fn default_interval() -> u32 {
    5000
}

/// Settings schema revision, bumped when the frontend must restructure something, such as renaming
/// a field. Adding a field does not bump it.
pub const SETTINGS_REVISION: u32 = 3;

/// Revision for a file without a `version` field: an old schema that migrations must run over.
/// It differs from `AppSettings::default()`, since a clean install has nothing to migrate.
fn default_version() -> String {
    "1".to_string()
}

fn default_max_zoom() -> u32 {
    600
}

fn default_window_opacity() -> u32 {
    100
}

fn default_fullscreen_opacity() -> u32 {
    40
}

fn default_image_info_opacity() -> u32 {
    80
}

fn default_settings_scale() -> u32 {
    100
}

fn default_interface_scale() -> u32 {
    100
}

fn default_details_panel_width() -> u32 {
    320
}

fn default_shortcuts() -> HashMap<String, String> {
    let mut shortcuts = HashMap::new();
    shortcuts.insert("next".to_string(), "ArrowRight".to_string());
    shortcuts.insert("prev".to_string(), "ArrowLeft".to_string());
    shortcuts.insert("first".to_string(), "Home".to_string());
    shortcuts.insert("last".to_string(), "End".to_string());
    shortcuts.insert("zoomIn".to_string(), "Ctrl+Equal".to_string());
    shortcuts.insert("zoomOut".to_string(), "Ctrl+Minus".to_string());
    shortcuts.insert("zoomReset".to_string(), "Ctrl+0".to_string());
    shortcuts.insert("zoomActual".to_string(), "Ctrl+1".to_string());
    shortcuts.insert("fitMode".to_string(), "F".to_string());
    shortcuts.insert("rotateRight".to_string(), "R".to_string());
    shortcuts.insert("rotateLeft".to_string(), "Shift+R".to_string());
    shortcuts.insert("flipHorizontal".to_string(), "H".to_string());
    shortcuts.insert("flipVertical".to_string(), "Shift+V".to_string());
    shortcuts.insert("saveAs".to_string(), "Ctrl+S".to_string());
    shortcuts.insert("copy".to_string(), "Ctrl+C".to_string());
    shortcuts.insert("copyAsFile".to_string(), "Ctrl+Alt+C".to_string());
    shortcuts.insert("cutFile".to_string(), "Ctrl+X".to_string());
    shortcuts.insert("paste".to_string(), "Ctrl+V".to_string());
    shortcuts.insert("duplicateFile".to_string(), "Ctrl+Shift+D".to_string());
    shortcuts.insert("delete".to_string(), "Delete".to_string());
    shortcuts.insert("openInExplorer".to_string(), "Ctrl+Shift+E".to_string());
    shortcuts.insert("undo".to_string(), "Ctrl+Z".to_string());
    shortcuts.insert("redo".to_string(), "Ctrl+Shift+Z".to_string());
    shortcuts.insert("maximize".to_string(), "F11".to_string());
    shortcuts.insert("fullscreen".to_string(), "F12".to_string());
    shortcuts.insert("info".to_string(), "I".to_string());
    shortcuts.insert("settings".to_string(), "Ctrl+Comma".to_string());
    shortcuts.insert("openFile".to_string(), "Ctrl+O".to_string());
    shortcuts.insert("toggleThumbnails".to_string(), "T".to_string());
    shortcuts.insert("rename".to_string(), "F2".to_string());
    shortcuts.insert("copyPath".to_string(), "Ctrl+Shift+C".to_string());
    shortcuts.insert("changeFolder".to_string(), "Ctrl+Shift+O".to_string());
    shortcuts.insert("closeApp".to_string(), "Escape".to_string());
    shortcuts.insert("magnifier".to_string(), "Z".to_string());
    shortcuts.insert("colorPicker".to_string(), "C".to_string());
    shortcuts.insert("crop".to_string(), "X".to_string());
    shortcuts.insert("miniMap".to_string(), "".to_string());
    shortcuts.insert("search".to_string(), "Ctrl+F".to_string());
    shortcuts.insert("restoreLast".to_string(), "Ctrl+Shift+T".to_string());
    shortcuts.insert("findDuplicates".to_string(), "Ctrl+D".to_string());
    shortcuts.insert("removeBackground".to_string(), "B".to_string());
    shortcuts.insert("designer".to_string(), "D".to_string());
    shortcuts.insert("print".to_string(), "Ctrl+P".to_string());
    shortcuts.insert("compare".to_string(), "Ctrl+Shift+K".to_string());
    shortcuts.insert("slideshow".to_string(), "F5".to_string());
    // Arrow keys still move to the next file inside a multi-page file.
    shortcuts.insert("nextFrame".to_string(), "PageDown".to_string());
    shortcuts.insert("prevFrame".to_string(), "PageUp".to_string());
    // Digits 0…5 rate the open file; zero clears the rating.
    shortcuts.insert("rating0".to_string(), "0".to_string());
    shortcuts.insert("rating1".to_string(), "1".to_string());
    shortcuts.insert("rating2".to_string(), "2".to_string());
    shortcuts.insert("rating3".to_string(), "3".to_string());
    shortcuts.insert("rating4".to_string(), "4".to_string());
    shortcuts.insert("rating5".to_string(), "5".to_string());
    shortcuts.insert("help".to_string(), "F1".to_string());
    shortcuts
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_readable_extension_but_webp_is_in_one_copy_group() {
        for ext in crate::utils::SUPPORTED_EXTENSIONS {
            let groups = COPY_WEBP_GROUPS
                .iter()
                .filter(|group| group.extensions.contains(ext))
                .count();
            let expected = usize::from(*ext != "webp");
            assert_eq!(groups, expected, "{ext} is in {groups} copy groups");
        }
    }

    #[test]
    fn unknown_enum_value_does_not_break_the_file() {
        let json = r#"{
            "appearance": { "theme": "solarized", "language": "ru" },
            "behavior": { "sortBy": "colour" }
        }"#;

        let settings: AppSettings =
            serde_json::from_str(json).expect("the settings must be readable");

        assert!(matches!(settings.appearance.theme, Theme::System));
        assert!(matches!(settings.behavior.sort_by, SortBy::Name));
        assert_eq!(settings.appearance.language, "ru");
    }

    /// Includes bindings this version does not know.
    #[test]
    fn brush_preset_dynamics_survive_round_trip() {
        let json = r#"{ "designer": { "brushPresets": [{
            "name": "Ink", "size": 12, "hardness": 80, "opacity": 100, "flow": 90,
            "angle": 0, "roundness": 100, "spacing": 10, "scatter": 0,
            "dynamics": [
                { "sensor": "pressure", "target": "size", "enabled": true,
                  "curve": [{ "input": 0, "output": 40 }, { "input": 255, "output": 255 }] },
                { "sensor": "rotation", "target": "angle", "enabled": true, "curve": [] }
            ]
        }] } }"#;

        let settings: AppSettings =
            serde_json::from_str(json).expect("the settings must be readable");
        let written = serde_json::to_value(&settings).expect("the settings must be writable");

        let original: serde_json::Value = serde_json::from_str(json).expect("the sample is JSON");
        assert_eq!(
            written["designer"]["brushPresets"][0]["dynamics"],
            original["designer"]["brushPresets"][0]["dynamics"]
        );
    }

    #[test]
    fn known_enum_values_still_parse() {
        let json = r#"{ "appearance": { "theme": "dark" }, "behavior": { "sortBy": "size" } }"#;

        let settings: AppSettings =
            serde_json::from_str(json).expect("the settings must be readable");

        assert!(matches!(settings.appearance.theme, Theme::Dark));
        assert!(matches!(settings.behavior.sort_by, SortBy::Size));
    }
}
