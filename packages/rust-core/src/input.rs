use crate::math::Vec2;
use crate::types::Sprite;

/// High-level tool selected by the user in the toolbar.
/// This controls what LMB drag on empty canvas does.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
#[allow(dead_code)]
pub enum ToolMode {
    #[default]
    Select, // LMB drag on empty = rubber-band area select
    Move,  // LMB drag on empty = camera pan
    Align, // Click sprite = snap it to grid immediately
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[allow(dead_code)] // Variants constructed via WASM bindings at runtime
pub enum InputMode {
    None,
    CameraPan,
    SpriteMove,
    SpriteResize(ResizeHandle),
    SpriteRotate,
    AreaSelect,
    LightDrag,        // New: Dragging light source
    FogDraw,          // New: Drawing fog rectangles
    FogErase,         // New: Erasing fog rectangles
    Measurement,      // New: Measurement tool
    CreateRectangle,  // New: Create rectangle sprite
    CreateCircle,     // New: Create circle sprite
    CreateLine,       // New: Create line sprite
    CreateText,       // New: Create text sprite
    DrawWall,         // New: Draw wall segment (two-click placement)
    CreatePolygon,    // New: Create polygon obstacle (multi-click, close-on-first-vertex)
    WallDrag,         // Dragging an existing wall to a new position
    WallEndpointDrag, // Dragging a single wall endpoint
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]
pub enum ResizeHandle {
    TopLeft,
    TopRight,
    BottomLeft,
    BottomRight,
    TopCenter,
    BottomCenter,
    LeftCenter,
    RightCenter,
}

// Several fields are read only by event_system/ (cfg wasm32), so they appear
// dead in native builds. The struct is shared across targets on purpose.
#[cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]
pub struct InputHandler {
    pub input_mode: InputMode,
    // A temporary camera pan overrides input_mode until the mouse is released.
    toolbar_mode: InputMode,
    pub tool_mode: ToolMode, // Current toolbar tool
    pub alt_pressed: bool,   // Alt key held — disables grid snap
    pub last_mouse_screen: Vec2,
    pub selected_sprite_id: Option<String>,
    pub selected_sprite_ids: Vec<String>, // New: Multiple selection support
    pub selected_wall_id: Option<String>,
    pub selected_wall_ids: Vec<String>,
    pub drag_offset: Vec2,
    pub rotation_start_angle: f64,
    pub sprite_initial_rotation: f64,
    pub area_select_start: Option<Vec2>, // New: Area selection start position
    pub area_select_current: Option<Vec2>, // New: Area selection current position

    // Lighting interaction state
    pub selected_light_id: Option<String>,
    pub light_drag_offset: Vec2,

    // Fog interaction state
    pub fog_draw_start: Option<Vec2>,
    pub fog_draw_current: Option<Vec2>,
    pub fog_mode: FogDrawMode,

    // Measurement tool state
    pub measurement_start: Option<Vec2>,
    pub measurement_current: Option<Vec2>,
    pub completed_measurement: Option<(Vec2, Vec2)>, // Persists after mouse up

    // Shape creation state
    pub shape_creation_start: Option<Vec2>,
    pub shape_creation_current: Option<Vec2>,

    // Double-click detection
    pub last_click_time: f64,
    pub last_click_sprite: Option<String>,

    // Wall drawing state (two-click placement)
    pub wall_draw_start: Option<Vec2>,
    pub wall_draw_current: Option<Vec2>,

    // Polygon creation state (multi-click, close on first vertex)
    pub polygon_vertices: Vec<Vec2>,
    pub polygon_cursor: Option<Vec2>,

    // Wall drag state
    pub dragged_wall_id: Option<String>,
    pub wall_drag_last: Vec2,
    // Wall endpoint drag state (0 = p1, 1 = p2)
    pub dragged_endpoint: u8,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[allow(dead_code)] // Variants used via WASM bindings
pub enum FogDrawMode {
    Hide,
    Reveal,
}

impl Default for InputHandler {
    fn default() -> Self {
        Self {
            input_mode: InputMode::None,
            toolbar_mode: InputMode::None,
            tool_mode: ToolMode::Select,
            alt_pressed: false,
            last_mouse_screen: Vec2::new(0.0, 0.0),
            selected_sprite_id: None,
            selected_sprite_ids: Vec::new(),
            selected_wall_id: None,
            selected_wall_ids: Vec::new(),
            drag_offset: Vec2::new(0.0, 0.0),
            rotation_start_angle: 0.0,
            sprite_initial_rotation: 0.0,
            area_select_start: None,
            area_select_current: None,
            selected_light_id: None,
            light_drag_offset: Vec2::new(0.0, 0.0),
            fog_draw_start: None,
            fog_draw_current: None,
            fog_mode: FogDrawMode::Hide,
            measurement_start: None,
            measurement_current: None,
            completed_measurement: None,
            shape_creation_start: None,
            shape_creation_current: None,
            last_click_time: 0.0,
            last_click_sprite: None,
            wall_draw_start: None,
            wall_draw_current: None,
            polygon_vertices: Vec::new(),
            polygon_cursor: None,
            dragged_wall_id: None,
            wall_drag_last: Vec2::new(0.0, 0.0),
            dragged_endpoint: 0,
        }
    }
}

#[allow(dead_code)] // Some methods only reachable via WASM bindings
impl InputHandler {
    pub fn new() -> Self {
        Self::default()
    }

    /// Reapplying the same toolbar choice (e.g. a style change) keeps its draft.
    pub fn set_toolbar_mode(&mut self, mode: InputMode) {
        if self.input_mode != mode || self.toolbar_mode != mode {
            self.toolbar_mode = mode;
            self.clear_measurement();
            self.cancel_shape_creation();
            self.cancel_wall_draw();
            self.cancel_polygon();
            self.input_mode = mode;
        }
    }

    pub fn start_camera_pan(&mut self) {
        // A drag cannot continue across a pan. Multi-click wall and polygon
        // drafts, and a completed ruler line, remain in world coordinates.
        self.measurement_start = None;
        self.measurement_current = None;
        self.cancel_shape_creation();
        self.input_mode = InputMode::CameraPan;
    }

    pub fn end_camera_pan(&mut self) {
        self.input_mode = self.toolbar_mode;
    }

    /// Preserve tool preferences, but never carry a gesture or selection into another table.
    pub fn reset_for_table_switch(&mut self) {
        *self = Self {
            input_mode: self.toolbar_mode,
            toolbar_mode: self.toolbar_mode,
            tool_mode: self.tool_mode,
            alt_pressed: self.alt_pressed,
            fog_mode: self.fog_mode,
            last_mouse_screen: self.last_mouse_screen,
            ..Self::default()
        };
    }

    // ===== SPRITE SELECTION METHODS =====

    pub fn get_selected_sprites(&self) -> &Vec<String> {
        &self.selected_sprite_ids
    }

    pub fn add_to_selection(&mut self, sprite_id: String) {
        self.clear_wall_selection();
        if !self.selected_sprite_ids.contains(&sprite_id) {
            self.selected_sprite_ids.push(sprite_id.clone());
        }
        self.selected_sprite_id = Some(sprite_id); // Keep primary selection for single operations
    }

    pub fn remove_from_selection(&mut self, sprite_id: &str) {
        self.selected_sprite_ids.retain(|id| id != sprite_id);
        if self.selected_sprite_id.as_ref() == Some(&sprite_id.to_string()) {
            self.selected_sprite_id = self.selected_sprite_ids.first().cloned();
        }
    }

    pub fn clear_selection(&mut self) {
        self.selected_sprite_ids.clear();
        self.selected_sprite_id = None;
        self.clear_wall_selection();
    }

    pub fn set_single_selection(&mut self, sprite_id: String) {
        self.clear_wall_selection();
        self.selected_sprite_ids.clear();
        self.selected_sprite_ids.push(sprite_id.clone());
        self.selected_sprite_id = Some(sprite_id);
    }

    pub fn has_multiple_selected(&self) -> bool {
        self.selected_sprite_ids.len() > 1
    }

    pub fn is_sprite_selected(&self, sprite_id: &str) -> bool {
        self.selected_sprite_ids.contains(&sprite_id.to_string())
    }

    pub fn get_selected_walls(&self) -> &[String] {
        &self.selected_wall_ids
    }

    pub fn clear_wall_selection(&mut self) {
        self.selected_wall_ids.clear();
        self.selected_wall_id = None;
    }

    pub fn remove_from_wall_selection(&mut self, wall_id: &str) {
        self.selected_wall_ids.retain(|id| id != wall_id);
        if self.selected_wall_id.as_deref() == Some(wall_id) {
            self.selected_wall_id = self.selected_wall_ids.first().cloned();
        }
    }

    pub fn set_single_wall_selection(&mut self, wall_id: String) {
        self.selected_sprite_ids.clear();
        self.selected_sprite_id = None;
        self.selected_wall_ids.clear();
        self.selected_wall_ids.push(wall_id.clone());
        self.selected_wall_id = Some(wall_id);
    }

    // Area selection methods
    pub fn start_area_selection(&mut self, world_pos: Vec2) {
        self.area_select_start = Some(world_pos);
        self.area_select_current = Some(world_pos);
        self.input_mode = InputMode::AreaSelect;
    }

    pub fn get_area_selection_rect(&self) -> Option<(Vec2, Vec2)> {
        if let (Some(start), Some(current)) = (self.area_select_start, self.area_select_current) {
            let min_x = start.x.min(current.x);
            let max_x = start.x.max(current.x);
            let min_y = start.y.min(current.y);
            let max_y = start.y.max(current.y);
            Some((Vec2::new(min_x, min_y), Vec2::new(max_x, max_y)))
        } else {
            None
        }
    }

    pub fn finish_area_selection(&mut self) {
        self.area_select_start = None;
        self.area_select_current = None;
        self.input_mode = InputMode::None;
    }

    // Light interaction methods
    pub fn start_light_drag(&mut self, light_id: String, world_pos: Vec2, light_pos: Vec2) {
        self.input_mode = InputMode::LightDrag;
        self.selected_light_id = Some(light_id);
        self.light_drag_offset = Vec2::new(light_pos.x - world_pos.x, light_pos.y - world_pos.y);
    }

    pub fn update_light_drag(&mut self, world_pos: Vec2) -> Option<Vec2> {
        if self.input_mode == InputMode::LightDrag {
            Some(Vec2::new(
                world_pos.x + self.light_drag_offset.x,
                world_pos.y + self.light_drag_offset.y,
            ))
        } else {
            None
        }
    }

    pub fn end_light_drag(&mut self) -> Option<String> {
        if self.input_mode == InputMode::LightDrag {
            self.input_mode = InputMode::None;
            let light_id = self.selected_light_id.take();
            self.light_drag_offset = Vec2::new(0.0, 0.0);
            light_id
        } else {
            None
        }
    }

    // Fog interaction methods
    pub fn start_fog_draw(&mut self, world_pos: Vec2, mode: FogDrawMode) {
        self.input_mode = match mode {
            FogDrawMode::Hide => InputMode::FogDraw,
            FogDrawMode::Reveal => InputMode::FogErase,
        };
        self.fog_mode = mode;
        self.fog_draw_start = Some(world_pos);
        self.fog_draw_current = Some(world_pos);
    }

    pub fn update_fog_draw(&mut self, world_pos: Vec2) -> Option<(Vec2, Vec2)> {
        if matches!(self.input_mode, InputMode::FogDraw | InputMode::FogErase) {
            self.fog_draw_current = Some(world_pos);
            self.fog_draw_start.map(|start| (start, world_pos))
        } else {
            None
        }
    }

    pub fn end_fog_draw(&mut self) -> Option<(Vec2, Vec2, FogDrawMode)> {
        if matches!(self.input_mode, InputMode::FogDraw | InputMode::FogErase) {
            self.input_mode = InputMode::None;
            if let (Some(start), Some(end)) =
                (self.fog_draw_start.take(), self.fog_draw_current.take())
            {
                let mode = self.fog_mode;
                Some((start, end, mode))
            } else {
                None
            }
        } else {
            None
        }
    }

    // ============================================================================
    // MEASUREMENT TOOL METHODS
    // ============================================================================

    pub fn start_measurement(&mut self, pos: Vec2) {
        self.measurement_start = Some(pos);
        self.measurement_current = Some(pos);
    }

    pub fn update_measurement(&mut self, pos: Vec2) {
        if self.measurement_start.is_some() {
            self.measurement_current = Some(pos);
        }
    }

    pub fn end_measurement(&mut self) -> Option<(Vec2, Vec2)> {
        if let (Some(start), Some(end)) = (self.measurement_start, self.measurement_current) {
            self.completed_measurement = Some((start, end)); // Save completed measurement
            self.measurement_start = None;
            self.measurement_current = None;
            Some((start, end))
        } else {
            None
        }
    }

    pub fn get_measurement_line(&self) -> Option<(Vec2, Vec2)> {
        // During active measurement, show current line
        if let (Some(start), Some(current)) = (self.measurement_start, self.measurement_current) {
            Some((start, current))
        }
        // After mouse up, show completed measurement until cleared
        else {
            self.completed_measurement
        }
    }

    pub fn clear_measurement(&mut self) {
        self.measurement_start = None;
        self.measurement_current = None;
        self.completed_measurement = None;
    }

    // ============================================================================
    // SHAPE CREATION METHODS
    // ============================================================================

    pub fn start_shape_creation(&mut self, pos: Vec2) {
        self.shape_creation_start = Some(pos);
        self.shape_creation_current = Some(pos);
    }

    pub fn update_shape_creation(&mut self, pos: Vec2) {
        if self.shape_creation_start.is_some() {
            self.shape_creation_current = Some(pos);
        }
    }

    pub fn end_shape_creation(&mut self) -> Option<(Vec2, Vec2)> {
        if let (Some(start), Some(end)) = (self.shape_creation_start, self.shape_creation_current) {
            self.shape_creation_start = None;
            self.shape_creation_current = None;
            Some((start, end))
        } else {
            None
        }
    }

    pub fn get_shape_creation_rect(&self) -> Option<(Vec2, Vec2)> {
        if let (Some(start), Some(current)) =
            (self.shape_creation_start, self.shape_creation_current)
        {
            Some((start, current))
        } else {
            None
        }
    }

    /// Check if a sprite click is a double-click (within 300ms of previous click on same sprite)
    /// Returns true if double-click detected
    pub fn check_double_click(&mut self, sprite_id: &str, current_time: f64) -> bool {
        const DOUBLE_CLICK_THRESHOLD_MS: f64 = 300.0;

        let is_double_click = if let Some(last_sprite) = &self.last_click_sprite {
            if last_sprite == sprite_id {
                let time_diff = current_time - self.last_click_time;
                time_diff < DOUBLE_CLICK_THRESHOLD_MS
            } else {
                false
            }
        } else {
            false
        };

        self.last_click_time = current_time;
        self.last_click_sprite = Some(sprite_id.to_string());
        is_double_click
    }

    // ============================================================================
    // WALL DRAWING METHODS (two-click placement)
    // ============================================================================

    /// First click: store start point and start live preview.
    /// Second click: return completed segment and reset start.
    /// Returns Some((start, end)) when a wall segment is ready to be created.
    pub fn register_wall_click(&mut self, pos: Vec2) -> Option<(Vec2, Vec2)> {
        if let Some(start) = self.wall_draw_start.take() {
            // Second click — complete the wall
            self.wall_draw_current = None;
            Some((start, pos))
        } else {
            // First click — start preview
            self.wall_draw_start = Some(pos);
            self.wall_draw_current = Some(pos);
            None
        }
    }

    pub fn update_wall_draw(&mut self, pos: Vec2) {
        if self.wall_draw_start.is_some() {
            self.wall_draw_current = Some(pos);
        }
    }

    pub fn get_wall_preview_line(&self) -> Option<(Vec2, Vec2)> {
        if let (Some(start), Some(current)) = (self.wall_draw_start, self.wall_draw_current) {
            Some((start, current))
        } else {
            None
        }
    }

    pub fn cancel_wall_draw(&mut self) {
        self.wall_draw_start = None;
        self.wall_draw_current = None;
    }

    pub fn cancel_shape_creation(&mut self) {
        self.shape_creation_start = None;
        self.shape_creation_current = None;
    }

    // ============================================================================
    // POLYGON CREATION
    // ============================================================================

    /// The distance threshold (world units) within which clicking near the first
    /// vertex closes the polygon.
    const POLYGON_CLOSE_THRESHOLD: f32 = 20.0;

    /// Add a vertex. Returns true if the click closes the polygon (≥3 verts, near first).
    pub fn add_polygon_vertex(&mut self, pos: Vec2) -> bool {
        if self.polygon_vertices.len() >= 3 {
            let first = self.polygon_vertices[0];
            let dx = pos.x - first.x;
            let dy = pos.y - first.y;
            if (dx * dx + dy * dy).sqrt() < Self::POLYGON_CLOSE_THRESHOLD {
                return true;
            }
        }
        self.polygon_vertices.push(pos);
        false
    }

    /// Move the live preview cursor.
    pub fn update_polygon_cursor(&mut self, pos: Vec2) {
        self.polygon_cursor = Some(pos);
    }

    /// Consume vertices and return them (resets state).
    pub fn close_polygon(&mut self) -> Option<Vec<Vec2>> {
        if self.polygon_vertices.len() < 3 {
            return None;
        }
        let verts = std::mem::take(&mut self.polygon_vertices);
        self.polygon_cursor = None;
        Some(verts)
    }

    /// Remove last placed vertex (undo).
    pub fn undo_polygon_vertex(&mut self) {
        self.polygon_vertices.pop();
    }

    /// Cancel polygon creation without emitting anything.
    pub fn cancel_polygon(&mut self) {
        self.polygon_vertices.clear();
        self.polygon_cursor = None;
    }

    // ===== ENHANCED INPUT METHODS FOR WASM =====

    /// Handle mouse down with modifier keys for multi-selection
    pub fn handle_mouse_down_with_modifiers(
        &mut self,
        _world_pos: crate::math::Vec2,
        ctrl_key: bool,
    ) -> InputResult {
        // parameter currently unused; retaining signature for future features
        if ctrl_key {
            InputResult::MultiSelectToggle
        } else {
            InputResult::SingleSelect
        }
    }
}

#[derive(Debug, Clone)]
#[allow(dead_code)]
pub enum InputResult {
    SingleSelect,
    MultiSelectToggle,
}

#[cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]
pub struct HandleDetector;

#[cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]
impl HandleDetector {
    pub fn point_in_handle(point: Vec2, handle_x: f32, handle_y: f32, handle_size: f32) -> bool {
        let half = handle_size * 0.5;
        point.x >= handle_x - half
            && point.x <= handle_x + half
            && point.y >= handle_y - half
            && point.y <= handle_y + half
    }

    pub fn get_resize_handle_for_non_rotated_sprite(
        sprite: &Sprite,
        world_pos: Vec2,
        zoom: f64,
    ) -> Option<ResizeHandle> {
        let sprite_pos = Vec2::new(sprite.world_x as f32, sprite.world_y as f32);
        let sprite_size = Vec2::new(
            (sprite.width * sprite.scale_x) as f32,
            (sprite.height * sprite.scale_y) as f32,
        );
        let border_threshold = 8.0 / zoom as f32; // Precise click detection

        let on_left = (world_pos.x >= sprite_pos.x - border_threshold)
            && (world_pos.x <= sprite_pos.x + border_threshold);
        let on_right = (world_pos.x >= sprite_pos.x + sprite_size.x - border_threshold)
            && (world_pos.x <= sprite_pos.x + sprite_size.x + border_threshold);
        let on_top = (world_pos.y >= sprite_pos.y - border_threshold)
            && (world_pos.y <= sprite_pos.y + border_threshold);
        let on_bottom = (world_pos.y >= sprite_pos.y + sprite_size.y - border_threshold)
            && (world_pos.y <= sprite_pos.y + sprite_size.y + border_threshold);

        let in_x_range = world_pos.x >= sprite_pos.x && world_pos.x <= sprite_pos.x + sprite_size.x;
        let in_y_range = world_pos.y >= sprite_pos.y && world_pos.y <= sprite_pos.y + sprite_size.y;

        // Check corners first
        if on_left && on_top {
            Some(ResizeHandle::TopLeft)
        } else if on_right && on_top {
            Some(ResizeHandle::TopRight)
        } else if on_left && on_bottom {
            Some(ResizeHandle::BottomLeft)
        } else if on_right && on_bottom {
            Some(ResizeHandle::BottomRight)
        } else if (on_left || on_right) && in_y_range {
            if on_left {
                Some(ResizeHandle::LeftCenter)
            } else {
                Some(ResizeHandle::RightCenter)
            }
        } else if (on_top || on_bottom) && in_x_range {
            if on_top {
                Some(ResizeHandle::TopCenter)
            } else {
                Some(ResizeHandle::BottomCenter)
            }
        } else {
            None
        }
    }

    pub fn get_resize_handle_for_cursor_detection(
        sprite: &Sprite,
        world_pos: Vec2,
        zoom: f64,
    ) -> Option<ResizeHandle> {
        let sprite_pos = Vec2::new(sprite.world_x as f32, sprite.world_y as f32);
        let sprite_size = Vec2::new(
            (sprite.width * sprite.scale_x) as f32,
            (sprite.height * sprite.scale_y) as f32,
        );
        // Very precise cursor detection - only on the border line
        let border_threshold = 4.0 / zoom as f32; // Much smaller for precise cursor feedback

        let on_left = (world_pos.x >= sprite_pos.x - border_threshold)
            && (world_pos.x <= sprite_pos.x + border_threshold);
        let on_right = (world_pos.x >= sprite_pos.x + sprite_size.x - border_threshold)
            && (world_pos.x <= sprite_pos.x + sprite_size.x + border_threshold);
        let on_top = (world_pos.y >= sprite_pos.y - border_threshold)
            && (world_pos.y <= sprite_pos.y + border_threshold);
        let on_bottom = (world_pos.y >= sprite_pos.y + sprite_size.y - border_threshold)
            && (world_pos.y <= sprite_pos.y + sprite_size.y + border_threshold);

        let in_x_range = world_pos.x >= sprite_pos.x && world_pos.x <= sprite_pos.x + sprite_size.x;
        let in_y_range = world_pos.y >= sprite_pos.y && world_pos.y <= sprite_pos.y + sprite_size.y;

        // Check corners first
        if on_left && on_top {
            Some(ResizeHandle::TopLeft)
        } else if on_right && on_top {
            Some(ResizeHandle::TopRight)
        } else if on_left && on_bottom {
            Some(ResizeHandle::BottomLeft)
        } else if on_right && on_bottom {
            Some(ResizeHandle::BottomRight)
        } else if (on_left || on_right) && in_y_range {
            if on_left {
                Some(ResizeHandle::LeftCenter)
            } else {
                Some(ResizeHandle::RightCenter)
            }
        } else if (on_top || on_bottom) && in_x_range {
            if on_top {
                Some(ResizeHandle::TopCenter)
            } else {
                Some(ResizeHandle::BottomCenter)
            }
        } else {
            None
        }
    }

    pub fn get_cursor_for_handle(handle: ResizeHandle) -> &'static str {
        match handle {
            ResizeHandle::TopLeft | ResizeHandle::BottomRight => "nw-resize",
            ResizeHandle::TopRight | ResizeHandle::BottomLeft => "ne-resize",
            ResizeHandle::TopCenter | ResizeHandle::BottomCenter => "ns-resize",
            ResizeHandle::LeftCenter | ResizeHandle::RightCenter => "ew-resize",
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // ===== CONSTRUCTION =====

    #[test]
    fn new_handler_defaults() {
        let h = InputHandler::new();
        assert_eq!(h.input_mode, InputMode::None);
        assert!(h.selected_sprite_ids.is_empty());
        assert!(h.selected_sprite_id.is_none());
    }

    // ===== SELECTION =====

    #[test]
    fn add_to_selection_deduplicates() {
        let mut h = InputHandler::new();
        h.add_to_selection("a".into());
        h.add_to_selection("a".into());
        assert_eq!(h.get_selected_sprites().len(), 1);
    }

    #[test]
    fn add_multiple_and_check() {
        let mut h = InputHandler::new();
        h.add_to_selection("a".into());
        h.add_to_selection("b".into());
        assert!(h.has_multiple_selected());
        assert!(h.is_sprite_selected("a"));
        assert!(h.is_sprite_selected("b"));
    }

    #[test]
    fn remove_from_selection_updates_primary() {
        let mut h = InputHandler::new();
        h.add_to_selection("a".into());
        h.add_to_selection("b".into());
        h.remove_from_selection("b");
        assert!(!h.is_sprite_selected("b"));
        assert_eq!(h.selected_sprite_id.as_deref(), Some("a"));
    }

    #[test]
    fn remove_primary_falls_back_to_first() {
        let mut h = InputHandler::new();
        h.add_to_selection("a".into());
        h.add_to_selection("b".into());
        h.remove_from_selection("a");
        assert_eq!(h.selected_sprite_id.as_deref(), Some("b"));
    }

    #[test]
    fn pan_preserves_a_polygon_until_the_table_changes() {
        let mut input = InputHandler::new();
        input.set_toolbar_mode(InputMode::CreatePolygon);
        input.polygon_vertices.push(Vec2::new(1.0, 2.0));
        input.start_camera_pan();
        input.end_camera_pan();
        assert_eq!(input.input_mode, InputMode::CreatePolygon);
        assert_eq!(input.polygon_vertices.len(), 1);

        input.start_camera_pan();
        input.reset_for_table_switch();
        assert_eq!(input.input_mode, InputMode::CreatePolygon);
        assert!(input.polygon_vertices.is_empty());
    }

    #[test]
    fn table_switch_keeps_the_tool_but_discards_the_draft() {
        for mode in [
            InputMode::Measurement,
            InputMode::CreateRectangle,
            InputMode::CreateCircle,
            InputMode::CreateLine,
            InputMode::CreateText,
            InputMode::DrawWall,
            InputMode::CreatePolygon,
        ] {
            let mut input = InputHandler::new();
            input.set_toolbar_mode(mode);
            input.start_measurement(Vec2::new(0.0, 0.0));
            input.polygon_vertices.push(Vec2::new(0.0, 0.0));
            input.reset_for_table_switch();
            assert_eq!(input.input_mode, mode);
            assert!(input.get_measurement_line().is_none());
            assert!(input.polygon_vertices.is_empty());
        }
    }

    #[test]
    fn changing_tools_discards_geometry_but_reapplying_the_tool_keeps_it() {
        let mut input = InputHandler::new();
        input.set_toolbar_mode(InputMode::CreatePolygon);
        input.polygon_vertices.push(Vec2::new(0.0, 0.0));
        input.set_toolbar_mode(InputMode::CreatePolygon);
        assert_eq!(input.polygon_vertices.len(), 1);
        input.set_toolbar_mode(InputMode::Measurement);
        assert!(input.polygon_vertices.is_empty());
        input.start_measurement(Vec2::new(0.0, 0.0));
        input.update_measurement(Vec2::new(10.0, 10.0));
        input.end_measurement();
        input.set_toolbar_mode(InputMode::CreateRectangle);
        assert!(input.get_measurement_line().is_none());
        input.start_shape_creation(Vec2::new(0.0, 0.0));
        input.set_toolbar_mode(InputMode::DrawWall);
        assert!(input.end_shape_creation().is_none());
        input.wall_draw_start = Some(Vec2::new(0.0, 0.0));
        input.set_toolbar_mode(InputMode::None);
        assert!(input.wall_draw_start.is_none());
    }

    #[test]
    fn table_switch_cancels_gestures_and_forgets_old_targets() {
        for mode in [
            InputMode::SpriteMove,
            InputMode::SpriteResize(ResizeHandle::LeftCenter),
            InputMode::SpriteRotate,
            InputMode::WallEndpointDrag,
            InputMode::LightDrag,
        ] {
            let mut input = InputHandler {
                input_mode: mode,
                tool_mode: ToolMode::Move,
                alt_pressed: true,
                fog_mode: FogDrawMode::Reveal,
                selected_light_id: Some("old-light".into()),
                dragged_wall_id: Some("old-wall".into()),
                last_click_sprite: Some("old-token".into()),
                polygon_vertices: vec![Vec2::new(1.0, 2.0)],
                ..Default::default()
            };
            input.set_single_selection("old-token".into());
            input.reset_for_table_switch();
            assert_eq!(input.input_mode, InputMode::None);
            assert!(input.selected_sprite_id.is_none());
            assert!(input.selected_sprite_ids.is_empty());
            assert!(input.dragged_wall_id.is_none());
            assert!(input.selected_light_id.is_none());
            assert!(input.last_click_sprite.is_none());
            assert!(input.polygon_vertices.is_empty());
            assert_eq!(input.tool_mode, ToolMode::Move);
            assert!(input.alt_pressed);
            assert_eq!(input.fog_mode, FogDrawMode::Reveal);
        }
    }

    #[test]
    fn clear_selection_empties_all() {
        let mut h = InputHandler::new();
        h.add_to_selection("a".into());
        h.add_to_selection("b".into());
        h.selected_wall_ids.push("wall-a".into());
        h.selected_wall_id = Some("wall-a".into());
        h.clear_selection();
        assert!(h.get_selected_sprites().is_empty());
        assert!(h.get_selected_walls().is_empty());
        assert!(h.selected_sprite_id.is_none());
        assert!(h.selected_wall_id.is_none());
    }

    #[test]
    fn set_single_selection_replaces() {
        let mut h = InputHandler::new();
        h.add_to_selection("a".into());
        h.add_to_selection("b".into());
        h.selected_wall_ids.push("wall-a".into());
        h.selected_wall_id = Some("wall-a".into());
        h.set_single_selection("c".into());
        assert_eq!(h.get_selected_sprites(), &vec!["c".to_string()]);
        assert!(h.get_selected_walls().is_empty());
        assert!(!h.has_multiple_selected());
    }

    #[test]
    fn set_single_wall_selection_replaces_sprite_selection() {
        let mut h = InputHandler::new();
        h.set_single_selection("sprite-a".into());
        h.set_single_wall_selection("wall-a".into());

        assert!(h.get_selected_sprites().is_empty());
        assert_eq!(h.get_selected_walls(), &["wall-a".to_string()]);
        assert_eq!(h.selected_wall_id.as_deref(), Some("wall-a"));
    }

    #[test]
    fn remove_selected_wall_updates_primary() {
        let mut h = InputHandler::new();
        h.set_single_wall_selection("wall-a".into());
        h.selected_wall_ids.push("wall-b".into());
        h.remove_from_wall_selection("wall-a");

        assert_eq!(h.get_selected_walls(), &["wall-b".to_string()]);
        assert_eq!(h.selected_wall_id.as_deref(), Some("wall-b"));
    }

    // ===== AREA SELECTION =====

    #[test]
    fn area_selection_lifecycle() {
        let mut h = InputHandler::new();
        h.start_area_selection(Vec2::new(10.0, 20.0));
        assert_eq!(h.input_mode, InputMode::AreaSelect);

        h.area_select_current = Some(Vec2::new(50.0, 60.0));
        let rect = h.get_area_selection_rect().unwrap();
        assert_eq!(rect.0, Vec2::new(10.0, 20.0));
        assert_eq!(rect.1, Vec2::new(50.0, 60.0));

        h.finish_area_selection();
        assert_eq!(h.input_mode, InputMode::None);
        assert!(h.get_area_selection_rect().is_none());
    }

    #[test]
    fn area_selection_rect_normalizes() {
        let mut h = InputHandler::new();
        h.start_area_selection(Vec2::new(50.0, 60.0));
        h.area_select_current = Some(Vec2::new(10.0, 20.0));
        let (min, max) = h.get_area_selection_rect().unwrap();
        assert_eq!(min, Vec2::new(10.0, 20.0));
        assert_eq!(max, Vec2::new(50.0, 60.0));
    }

    // ===== LIGHT DRAG =====

    #[test]
    fn light_drag_lifecycle() {
        let mut h = InputHandler::new();
        h.start_light_drag(
            "light1".into(),
            Vec2::new(100.0, 100.0),
            Vec2::new(110.0, 120.0),
        );
        assert_eq!(h.input_mode, InputMode::LightDrag);

        let new_pos = h.update_light_drag(Vec2::new(200.0, 200.0)).unwrap();
        assert_eq!(new_pos, Vec2::new(210.0, 220.0));

        let id = h.end_light_drag().unwrap();
        assert_eq!(id, "light1");
        assert_eq!(h.input_mode, InputMode::None);
    }

    #[test]
    fn light_drag_update_wrong_mode_returns_none() {
        let mut h = InputHandler::new();
        assert!(h.update_light_drag(Vec2::new(0.0, 0.0)).is_none());
    }

    #[test]
    fn light_drag_end_wrong_mode_returns_none() {
        let mut h = InputHandler::new();
        assert!(h.end_light_drag().is_none());
    }

    // ===== FOG DRAWING =====

    #[test]
    fn fog_draw_hide_lifecycle() {
        let mut h = InputHandler::new();
        h.start_fog_draw(Vec2::new(0.0, 0.0), FogDrawMode::Hide);
        assert_eq!(h.input_mode, InputMode::FogDraw);

        let rect = h.update_fog_draw(Vec2::new(100.0, 100.0)).unwrap();
        assert_eq!(rect.0, Vec2::new(0.0, 0.0));
        assert_eq!(rect.1, Vec2::new(100.0, 100.0));

        let (start, end, mode) = h.end_fog_draw().unwrap();
        assert_eq!(start, Vec2::new(0.0, 0.0));
        assert_eq!(end, Vec2::new(100.0, 100.0));
        assert_eq!(mode, FogDrawMode::Hide);
        assert_eq!(h.input_mode, InputMode::None);
    }

    #[test]
    fn fog_draw_reveal_uses_erase_mode() {
        let mut h = InputHandler::new();
        h.start_fog_draw(Vec2::new(0.0, 0.0), FogDrawMode::Reveal);
        assert_eq!(h.input_mode, InputMode::FogErase);
    }

    #[test]
    fn fog_draw_end_wrong_mode_returns_none() {
        let mut h = InputHandler::new();
        assert!(h.end_fog_draw().is_none());
    }

    // ===== MEASUREMENT =====

    #[test]
    fn measurement_lifecycle() {
        let mut h = InputHandler::new();
        h.start_measurement(Vec2::new(0.0, 0.0));
        h.update_measurement(Vec2::new(30.0, 40.0));

        let line = h.get_measurement_line().unwrap();
        assert_eq!(line.0, Vec2::new(0.0, 0.0));
        assert_eq!(line.1, Vec2::new(30.0, 40.0));

        let (start, end) = h.end_measurement().unwrap();
        assert_eq!(start, Vec2::new(0.0, 0.0));
        assert_eq!(end, Vec2::new(30.0, 40.0));

        // completed measurement persists
        assert!(h.get_measurement_line().is_some());
        h.clear_measurement();
        assert!(h.get_measurement_line().is_none());

        h.start_measurement(Vec2::new(1.0, 2.0));
        h.update_measurement(Vec2::new(3.0, 4.0));
        h.clear_measurement();
        assert!(h.end_measurement().is_none());
        assert!(h.get_measurement_line().is_none());
    }

    #[test]
    fn measurement_update_without_start_is_noop() {
        let mut h = InputHandler::new();
        h.update_measurement(Vec2::new(10.0, 10.0));
        assert!(h.measurement_current.is_none());
    }

    // ===== SHAPE CREATION =====

    #[test]
    fn shape_creation_lifecycle() {
        let mut h = InputHandler::new();
        h.start_shape_creation(Vec2::new(10.0, 10.0));
        h.update_shape_creation(Vec2::new(50.0, 50.0));

        let rect = h.get_shape_creation_rect().unwrap();
        assert_eq!(rect.0, Vec2::new(10.0, 10.0));
        assert_eq!(rect.1, Vec2::new(50.0, 50.0));

        let (start, end) = h.end_shape_creation().unwrap();
        assert_eq!(start, Vec2::new(10.0, 10.0));
        assert_eq!(end, Vec2::new(50.0, 50.0));

        assert!(h.get_shape_creation_rect().is_none());
    }

    #[test]
    fn shape_creation_update_without_start_is_noop() {
        let mut h = InputHandler::new();
        h.update_shape_creation(Vec2::new(10.0, 10.0));
        assert!(h.shape_creation_current.is_none());
    }

    // ===== DOUBLE-CLICK =====

    #[test]
    fn double_click_detected_within_threshold() {
        let mut h = InputHandler::new();
        assert!(!h.check_double_click("sprite1", 1000.0));
        assert!(h.check_double_click("sprite1", 1200.0)); // 200ms < 300ms
    }

    #[test]
    fn double_click_not_detected_different_sprites() {
        let mut h = InputHandler::new();
        h.check_double_click("sprite1", 1000.0);
        assert!(!h.check_double_click("sprite2", 1100.0));
    }

    #[test]
    fn double_click_not_detected_after_threshold() {
        let mut h = InputHandler::new();
        h.check_double_click("sprite1", 1000.0);
        assert!(!h.check_double_click("sprite1", 1500.0)); // 500ms > 300ms
    }

    // ===== WALL DRAWING =====

    #[test]
    fn wall_draw_two_click() {
        let mut h = InputHandler::new();
        // First click returns None
        assert!(h.register_wall_click(Vec2::new(0.0, 0.0)).is_none());
        assert!(h.get_wall_preview_line().is_some());

        h.update_wall_draw(Vec2::new(50.0, 50.0));
        let preview = h.get_wall_preview_line().unwrap();
        assert_eq!(preview.1, Vec2::new(50.0, 50.0));

        // Second click returns segment
        let (start, end) = h.register_wall_click(Vec2::new(100.0, 100.0)).unwrap();
        assert_eq!(start, Vec2::new(0.0, 0.0));
        assert_eq!(end, Vec2::new(100.0, 100.0));
        assert!(h.get_wall_preview_line().is_none());
    }

    #[test]
    fn wall_draw_cancel_resets() {
        let mut h = InputHandler::new();
        h.register_wall_click(Vec2::new(0.0, 0.0));
        h.cancel_wall_draw();
        assert!(h.get_wall_preview_line().is_none());
    }

    // ===== POLYGON CREATION =====

    #[test]
    fn polygon_add_vertices_and_close() {
        let mut h = InputHandler::new();
        assert!(!h.add_polygon_vertex(Vec2::new(0.0, 0.0)));
        assert!(!h.add_polygon_vertex(Vec2::new(100.0, 0.0)));
        assert!(!h.add_polygon_vertex(Vec2::new(100.0, 100.0)));
        // Click near first vertex to close
        assert!(h.add_polygon_vertex(Vec2::new(5.0, 5.0)));

        let verts = h.close_polygon().unwrap();
        assert_eq!(verts.len(), 3);
    }

    #[test]
    fn polygon_close_requires_min_3_vertices() {
        let mut h = InputHandler::new();
        h.add_polygon_vertex(Vec2::new(0.0, 0.0));
        h.add_polygon_vertex(Vec2::new(100.0, 0.0));
        assert!(h.close_polygon().is_none());
    }

    #[test]
    fn polygon_undo_vertex() {
        let mut h = InputHandler::new();
        h.add_polygon_vertex(Vec2::new(0.0, 0.0));
        h.add_polygon_vertex(Vec2::new(100.0, 0.0));
        h.undo_polygon_vertex();
        assert_eq!(h.polygon_vertices.len(), 1);
    }

    #[test]
    fn polygon_cancel_clears_all() {
        let mut h = InputHandler::new();
        h.add_polygon_vertex(Vec2::new(0.0, 0.0));
        h.add_polygon_vertex(Vec2::new(100.0, 0.0));
        h.cancel_polygon();
        assert!(h.polygon_vertices.is_empty());
        assert!(h.polygon_cursor.is_none());
    }

    #[test]
    fn polygon_cursor_updates() {
        let mut h = InputHandler::new();
        h.update_polygon_cursor(Vec2::new(42.0, 42.0));
        assert_eq!(h.polygon_cursor, Some(Vec2::new(42.0, 42.0)));
    }

    // ===== MODIFIERS =====

    #[test]
    fn modifier_ctrl_returns_multi_select() {
        let mut h = InputHandler::new();
        let result = h.handle_mouse_down_with_modifiers(Vec2::new(0.0, 0.0), true);
        assert!(matches!(result, InputResult::MultiSelectToggle));
    }

    #[test]
    fn modifier_no_ctrl_returns_single_select() {
        let mut h = InputHandler::new();
        let result = h.handle_mouse_down_with_modifiers(Vec2::new(0.0, 0.0), false);
        assert!(matches!(result, InputResult::SingleSelect));
    }

    // ===== HANDLE DETECTOR =====

    #[test]
    fn point_in_handle_center() {
        assert!(HandleDetector::point_in_handle(
            Vec2::new(50.0, 50.0),
            50.0,
            50.0,
            10.0
        ));
    }

    #[test]
    fn point_outside_handle() {
        assert!(!HandleDetector::point_in_handle(
            Vec2::new(100.0, 100.0),
            50.0,
            50.0,
            10.0
        ));
    }

    #[test]
    fn resize_handle_top_left_corner() {
        let sprite = Sprite::new(
            "s1".into(),
            100.0,
            100.0,
            200.0,
            200.0,
            "tokens".into(),
            "table-1".into(),
        );
        let handle = HandleDetector::get_resize_handle_for_non_rotated_sprite(
            &sprite,
            Vec2::new(100.0, 100.0),
            1.0,
        );
        assert_eq!(handle, Some(ResizeHandle::TopLeft));
    }

    #[test]
    fn resize_handle_bottom_right_corner() {
        let sprite = Sprite::new(
            "s1".into(),
            100.0,
            100.0,
            200.0,
            200.0,
            "tokens".into(),
            "table-1".into(),
        );
        let handle = HandleDetector::get_resize_handle_for_non_rotated_sprite(
            &sprite,
            Vec2::new(300.0, 300.0),
            1.0,
        );
        assert_eq!(handle, Some(ResizeHandle::BottomRight));
    }

    #[test]
    fn resize_handle_none_for_center() {
        let sprite = Sprite::new(
            "s1".into(),
            100.0,
            100.0,
            200.0,
            200.0,
            "tokens".into(),
            "table-1".into(),
        );
        let handle = HandleDetector::get_resize_handle_for_non_rotated_sprite(
            &sprite,
            Vec2::new(200.0, 200.0),
            1.0,
        );
        assert!(handle.is_none());
    }

    #[test]
    fn cursor_for_handles() {
        assert_eq!(
            HandleDetector::get_cursor_for_handle(ResizeHandle::TopLeft),
            "nw-resize"
        );
        assert_eq!(
            HandleDetector::get_cursor_for_handle(ResizeHandle::TopCenter),
            "ns-resize"
        );
        assert_eq!(
            HandleDetector::get_cursor_for_handle(ResizeHandle::RightCenter),
            "ew-resize"
        );
    }

    #[test]
    fn cursor_detection_more_precise_than_resize() {
        let sprite = Sprite::new(
            "s1".into(),
            100.0,
            100.0,
            200.0,
            200.0,
            "tokens".into(),
            "table-1".into(),
        );
        // At 6px from edge: resize (threshold 8) detects, cursor (threshold 4) does not
        let handle_resize = HandleDetector::get_resize_handle_for_non_rotated_sprite(
            &sprite,
            Vec2::new(106.0, 200.0),
            1.0,
        );
        let handle_cursor = HandleDetector::get_resize_handle_for_cursor_detection(
            &sprite,
            Vec2::new(106.0, 200.0),
            1.0,
        );
        assert!(handle_resize.is_some());
        assert!(handle_cursor.is_none());
    }
}
