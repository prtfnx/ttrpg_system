use crate::input::InputMode;
use crate::math::*;
use crate::types::*;
use serde::Deserialize;
use wasm_bindgen::prelude::*;

use super::RenderEngine;

#[derive(Deserialize)]
struct PolygonPoint {
    x: f32,
    y: f32,
}

#[wasm_bindgen]
impl RenderEngine {
    // Camera and viewport
    #[wasm_bindgen]
    pub fn resize_canvas(&mut self, width: f32, height: f32) {
        self.canvas_size = Vec2::new(width, height);
        self.texture_manager
            .update_canvas_size(width.max(0.0) as u32, height.max(0.0) as u32);
        self.update_view_matrix();
    }

    pub fn set_zoom(&mut self, zoom: f64) {
        self.camera.zoom = zoom.clamp(0.1, 5.0);
        self.update_view_matrix();
    }

    #[wasm_bindgen]
    pub fn set_camera(&mut self, world_x: f64, world_y: f64, zoom: f64) {
        self.camera.world_x = world_x;
        self.camera.world_y = world_y;
        self.camera.zoom = zoom.clamp(0.1, 5.0);
        self.update_view_matrix();
    }

    #[wasm_bindgen]
    pub fn screen_to_world(&self, screen_x: f32, screen_y: f32) -> Vec<f64> {
        let world = self.camera.screen_to_world(Vec2::new(screen_x, screen_y));
        vec![world.x as f64, world.y as f64]
    }

    #[wasm_bindgen]
    pub fn world_to_screen(&self, world_x: f32, world_y: f32) -> Vec<f64> {
        let screen = self.camera.world_to_screen(Vec2::new(world_x, world_y));
        vec![screen.x as f64, screen.y as f64]
    }

    #[wasm_bindgen]
    pub fn get_active_table_world_bounds(&self) -> Result<Vec<f64>, JsValue> {
        self.table_manager
            .get_active_table_world_bounds()
            .map(|(x, y, w, h)| vec![x, y, w, h])
            .ok_or_else(|| {
                web_sys::console::error_1(
                    &"[TABLE-ERROR] [ERR] CRITICAL: No active table found!".into(),
                );
                JsValue::from_str("No active table found")
            })
    }

    #[wasm_bindgen]
    pub fn get_active_table_id(&self) -> Option<String> {
        self.table_manager.get_active_table_id()
    }

    // Grid settings
    #[wasm_bindgen]
    pub fn set_grid_enabled(&mut self, enabled: bool) {
        self.grid_system.set_enabled(enabled);
    }
    #[wasm_bindgen]
    pub fn set_grid_snapping(&mut self, enabled: bool) {
        self.grid_system.set_snapping(enabled);
    }

    #[wasm_bindgen]
    pub fn set_grid_size(&mut self, size: f32) {
        self.grid_system.set_size(size);
    }

    // Lighting system methods
    #[wasm_bindgen]
    pub fn set_ambient_light(&mut self, level: f32) {
        self.fog.set_ambient_light(level);
    }

    #[wasm_bindgen]
    pub fn set_dynamic_lighting_enabled(&mut self, enabled: bool) {
        self.fog.set_dynamic_lighting_enabled(enabled);
    }

    #[wasm_bindgen]
    pub fn add_fog_polygon(&mut self, id: &str, polygon: JsValue) -> Result<(), JsValue> {
        let points: Vec<PolygonPoint> = serde_wasm_bindgen::from_value(polygon)
            .map_err(|err| JsValue::from_str(&format!("Invalid fog polygon payload: {}", err)))?;
        let mut flat = Vec::with_capacity(points.len() * 2);
        for point in points {
            flat.push(point.x);
            flat.push(point.y);
        }
        self.fog.add_vision_polygon(id.to_string(), flat);
        Ok(())
    }

    #[wasm_bindgen]
    pub fn remove_fog_polygon(&mut self, id: &str) {
        self.fog.remove_vision_polygon(id);
    }

    #[wasm_bindgen]
    pub fn clear_vision_polygons(&mut self) {
        self.fog.clear_vision_polygons();
    }

    #[wasm_bindgen]
    pub fn add_light(&mut self, id: &str, x: f32, y: f32) {
        web_sys::console::log_1(
            &format!("[RUST] add_light called: id={}, x={}, y={}", id, x, y).into(),
        );

        let Some(table_id) = self.table_manager.get_active_table_id() else {
            web_sys::console::warn_1(&"[RUST] Ignoring light without an active table".into());
            return;
        };

        self.add_light_for_table(id, x, y, &table_id);
    }

    /// Add a synchronized light to its authoritative table instead of inferring
    /// ownership from whichever table happens to be active at call time.
    #[wasm_bindgen]
    pub fn add_light_for_table(&mut self, id: &str, x: f32, y: f32, table_id: &str) {
        if !self.table_manager.contains_table(table_id) {
            web_sys::console::warn_1(
                &format!("[RUST] Ignoring light for unknown table '{}'", table_id).into(),
            );
            return;
        }

        let light = crate::lighting::Light::new(id.to_string(), x, y, table_id.to_string());
        self.lighting.add_light(light);
        web_sys::console::log_1(
            &format!(
                "[RUST] Light added to table '{}'. Total lights: {}",
                table_id,
                self.lighting.get_light_count()
            )
            .into(),
        );
    }

    #[wasm_bindgen]
    pub fn remove_light(&mut self, id: &str) {
        self.lighting.remove_light(id);
    }

    #[wasm_bindgen]
    pub fn set_light_color(&mut self, id: &str, r: f32, g: f32, b: f32, a: f32) {
        if let Some(light) = self.lighting.get_light_mut(id) {
            light.set_color(Color::new(r, g, b, a));
        }
    }

    #[wasm_bindgen]
    pub fn set_light_intensity(&mut self, id: &str, intensity: f32) {
        if let Some(light) = self.lighting.get_light_mut(id) {
            light.set_intensity(intensity);
        }
    }

    #[wasm_bindgen]
    pub fn set_light_radius(&mut self, id: &str, radius: f32) {
        if let Some(light) = self.lighting.get_light_mut(id) {
            light.set_radius(radius);
        }
    }

    #[wasm_bindgen]
    pub fn toggle_light(&mut self, id: &str) {
        if let Some(light) = self.lighting.get_light_mut(id) {
            light.toggle();
        }
    }

    #[wasm_bindgen]
    pub fn set_light_enabled(&mut self, id: &str, enabled: bool) {
        if let Some(light) = self.lighting.get_light_mut(id) {
            light.set_enabled(enabled);
        }
    }

    #[wasm_bindgen]
    pub fn update_light_position(&mut self, id: &str, x: f32, y: f32) {
        self.lighting.update_light_position(id, Vec2::new(x, y));
    }

    // Fog of war methods
    #[wasm_bindgen]
    pub fn set_gm_mode(&mut self, is_gm: bool) {
        self.is_gm = is_gm;
        self.fog.set_gm_mode(is_gm);
    }

    #[wasm_bindgen]
    pub fn set_active_layer(&mut self, layer_name: &str) {
        self.active_layer = layer_name.to_string();
    }

    #[wasm_bindgen]
    pub fn add_fog_rectangle(
        &mut self,
        id: &str,
        start_x: f32,
        start_y: f32,
        end_x: f32,
        end_y: f32,
        mode: &str,
    ) {
        let Some(table_id) = self.table_manager.get_active_table_id() else {
            web_sys::console::warn_1(
                &"[RUST] Ignoring fog rectangle without an active table".into(),
            );
            return;
        };

        self.fog.add_fog_rectangle(
            id.to_string(),
            start_x,
            start_y,
            end_x,
            end_y,
            mode,
            table_id.clone(),
        );
        #[cfg(debug_assertions)]
        web_sys::console::debug_1(
            &format!("[RUST-DEBUG] Fog rectangle added to table '{}'", table_id).into(),
        );
    }

    #[wasm_bindgen]
    pub fn remove_fog_rectangle(&mut self, id: &str) {
        self.fog.remove_fog_rectangle(id);
    }

    #[wasm_bindgen]
    pub fn clear_fog(&mut self) {
        self.fog.clear_fog();
    }

    #[wasm_bindgen]
    pub fn hide_entire_table(&mut self, table_width: f32, table_height: f32) {
        let Some(table_id) = self.table_manager.get_active_table_id() else {
            web_sys::console::warn_1(
                &"[RUST] Ignoring full-table fog without an active table".into(),
            );
            return;
        };

        self.fog
            .hide_entire_table(table_width, table_height, table_id);
    }

    pub fn is_point_in_fog(&self, x: f32, y: f32) -> bool {
        self.fog.is_point_in_fog(x, y)
    }

    pub fn is_in_fog_draw_mode(&self) -> bool {
        matches!(
            self.input.input_mode,
            InputMode::FogDraw | InputMode::FogErase
        )
    }

    pub fn is_in_light_drag_mode(&self) -> bool {
        self.input.input_mode == InputMode::LightDrag
    }

    // Wall management
    #[wasm_bindgen]
    pub fn add_wall(&mut self, wall_json: &str) -> bool {
        let ok = self.wall_manager.add_wall_from_json(wall_json);
        if ok {
            self.mark_occlusion_dirty();
        }
        ok
    }

    #[wasm_bindgen]
    pub fn remove_wall(&mut self, wall_id: &str) -> bool {
        let removed = self.wall_manager.remove_wall(wall_id);
        if removed {
            self.mark_occlusion_dirty();
            self.input.remove_from_wall_selection(wall_id);
        }
        removed
    }

    #[wasm_bindgen]
    pub fn update_wall(&mut self, wall_id: &str, updates_json: &str) -> bool {
        let ok = self.wall_manager.update_from_json(wall_id, updates_json);
        if ok {
            self.mark_occlusion_dirty();
        }
        ok
    }

    #[wasm_bindgen]
    pub fn clear_walls(&mut self) {
        self.wall_manager.clear();
        self.mark_occlusion_dirty();
    }

    #[wasm_bindgen]
    pub fn get_wall_render_data(&self) -> js_sys::Float32Array {
        let data = self.wall_manager.get_render_data();
        js_sys::Float32Array::from(data.as_slice())
    }

    #[wasm_bindgen]
    pub fn get_occlusion_revision(&mut self) -> u32 {
        self.ensure_occlusion_scene_current();
        self.occlusion_scene.revision()
    }

    /// Replace read-only boundaries for the resident table without creating sprites.
    #[wasm_bindgen]
    pub fn replace_occlusion_geometry(&mut self, table_id: &str, geometry_json: &str) -> bool {
        if self.table_manager.active_table_id() != Some(table_id) {
            return false;
        }
        let parsed = crate::server_occlusion::ServerOcclusion::parse(geometry_json);
        let valid_payload = parsed.is_some();
        let next = (
            table_id.to_owned(),
            parsed.unwrap_or_else(crate::server_occlusion::ServerOcclusion::unavailable),
        );
        if self.server_occlusion.as_ref() != Some(&next) {
            self.server_occlusion = Some(next);
            self.mark_occlusion_dirty();
        }
        valid_payload
    }

    #[wasm_bindgen]
    pub fn compute_sight_visibility_polygons(&mut self, sources: &js_sys::Float32Array) -> JsValue {
        self.ensure_occlusion_scene_current();
        if !self.server_occlusion_available() {
            return js_sys::Array::new().into();
        }
        crate::geometry::compute_visibility_polygons_impl(
            &self.occlusion_scene.sight,
            &sources.to_vec(),
            &mut self.visibility_workspace,
        )
    }

    #[wasm_bindgen]
    pub fn compute_light_visibility_polygons(&mut self, sources: &js_sys::Float32Array) -> JsValue {
        self.ensure_occlusion_scene_current();
        if !self.server_occlusion_available() {
            return js_sys::Array::new().into();
        }
        crate::geometry::compute_visibility_polygons_impl(
            &self.occlusion_scene.light,
            &sources.to_vec(),
            &mut self.visibility_workspace,
        )
    }

    /// Returns wall IDs in the same order as get_wall_render_data().
    #[wasm_bindgen]
    pub fn get_wall_ids(&self) -> Vec<JsValue> {
        self.wall_manager
            .get_wall_ids()
            .into_iter()
            .map(|id| JsValue::from_str(&id))
            .collect()
    }

    #[wasm_bindgen]
    pub fn set_current_user_id(&mut self, user_id: i32) {
        self.current_user_id = Some(user_id);
    }

    // Input mode control
    #[wasm_bindgen]
    pub fn set_input_mode_select(&mut self) {
        self.input.set_toolbar_mode(InputMode::None);
    }

    /// Set the active tool mode (select / move / align).
    #[wasm_bindgen]
    pub fn set_tool_mode(&mut self, mode: &str) {
        self.input.tool_mode = match mode {
            "move" => crate::input::ToolMode::Move,
            "align" => crate::input::ToolMode::Align,
            _ => crate::input::ToolMode::Select,
        };
        self.input.set_toolbar_mode(InputMode::None);
    }

    /// Snap all currently selected sprites to the nearest grid cell corner.
    #[wasm_bindgen]
    pub fn align_selected_to_grid(&mut self) {
        let cell = self.grid_system.get_size() as f64;
        if cell <= 0.0 {
            return;
        }
        let ids: Vec<String> = self.input.selected_sprite_ids.iter().cloned().collect();
        for id in &ids {
            // Collect snapped position first, then apply
            let snapped = {
                let layers = self.layer_manager.get_layers();
                layers.values().find_map(|l| {
                    l.sprites.iter().find(|s| s.id == *id).map(|s| {
                        let x = (s.world_x / cell).round() * cell;
                        let y = (s.world_y / cell).round() * cell;
                        (x, y)
                    })
                })
            };
            if let Some((x, y)) = snapped {
                self.layer_manager
                    .update_sprite_position(id, crate::math::Vec2::new(x as f32, y as f32));
            }
        }
    }
    #[wasm_bindgen]
    pub fn set_input_mode_measurement(&mut self) {
        self.input.set_toolbar_mode(InputMode::Measurement);
    }
    #[wasm_bindgen]
    pub fn set_input_mode_create_rectangle(&mut self) {
        self.input.set_toolbar_mode(InputMode::CreateRectangle);
    }
    #[wasm_bindgen]
    pub fn set_input_mode_create_circle(&mut self) {
        self.input.set_toolbar_mode(InputMode::CreateCircle);
    }
    #[wasm_bindgen]
    pub fn set_input_mode_create_line(&mut self) {
        self.input.set_toolbar_mode(InputMode::CreateLine);
    }
    #[wasm_bindgen]
    pub fn set_input_mode_create_text(&mut self) {
        self.input.set_toolbar_mode(InputMode::CreateText);
    }
    #[wasm_bindgen]
    pub fn set_input_mode_draw_wall(&mut self) {
        self.input.set_toolbar_mode(InputMode::DrawWall);
    }
    #[wasm_bindgen]
    pub fn set_input_mode_create_polygon(&mut self) {
        self.input.set_toolbar_mode(InputMode::CreatePolygon);
    }

    // Actions system
    pub fn batch_actions(&mut self, actions: &JsValue) -> JsValue {
        self.actions.batch_actions(actions)
    }
    pub fn can_undo(&self) -> bool {
        self.actions.can_undo()
    }
    pub fn can_redo(&self) -> bool {
        self.actions.can_redo()
    }

    // Layer management
    #[wasm_bindgen]
    pub fn set_layer_opacity(&mut self, layer_name: &str, opacity: f32) -> bool {
        self.layer_manager.set_layer_opacity(layer_name, opacity)
    }

    #[wasm_bindgen]
    pub fn set_layer_visibility(&mut self, layer_name: &str, visible: bool) -> bool {
        self.layer_manager.set_layer_visibility(layer_name, visible)
    }

    #[wasm_bindgen]
    pub fn set_layer_blend_mode(&mut self, layer_name: &str, blend_mode: &str) -> bool {
        use crate::types::BlendMode;
        let blend_mode = match blend_mode {
            "alpha" => BlendMode::Alpha,
            "additive" => BlendMode::Additive,
            "modulate" => BlendMode::Modulate,
            "multiply" => BlendMode::Multiply,
            _ => return false,
        };
        self.layer_manager
            .set_layer_blend_mode(layer_name, blend_mode)
    }

    #[wasm_bindgen]
    pub fn set_layer_color(&mut self, layer_name: &str, r: f32, g: f32, b: f32) -> bool {
        self.layer_manager.set_layer_color(layer_name, r, g, b)
    }

    #[wasm_bindgen]
    pub fn get_layer_names(&self) -> Vec<String> {
        self.layer_manager.get_layers().keys().cloned().collect()
    }

    #[wasm_bindgen]
    pub fn get_layer_sprite_count(&self, layer_name: &str) -> usize {
        if let Some(layer) = self.layer_manager.get_layer(layer_name) {
            layer.sprites.len()
        } else {
            0
        }
    }

    pub fn clear_layer(&mut self, layer_name: &str) -> bool {
        if let Some(layer) = self.layer_manager.get_layer_mut(layer_name) {
            layer.sprites.clear();
            true
        } else {
            false
        }
    }

    // Authoritative paint-object methods.
    #[wasm_bindgen]
    pub fn paint_replace_object_snapshot(
        &mut self,
        table_id: &str,
        revision: f64,
        objects_json: &str,
    ) -> bool {
        let Some(revision) = parse_paint_integer(revision) else {
            return false;
        };
        let applied = self
            .paint
            .replace_object_snapshot_json(table_id, revision, objects_json);
        if applied {
            self.renderer.clear_cached_triangles_with_prefix("paint:");
        }
        applied
    }

    #[wasm_bindgen]
    pub fn paint_upsert_object(
        &mut self,
        table_id: &str,
        revision: f64,
        object_json: &str,
    ) -> bool {
        let Some(revision) = parse_paint_integer(revision) else {
            return false;
        };
        let applied = self
            .paint
            .upsert_object_json(table_id, revision, object_json);
        if applied {
            self.clear_paint_object_buffers(table_id, object_json);
        }
        applied
    }

    #[wasm_bindgen]
    pub fn paint_remove_object(
        &mut self,
        table_id: &str,
        revision: f64,
        object_id: &str,
        deleted_version: f64,
    ) -> bool {
        let Some(revision) = parse_paint_integer(revision) else {
            return false;
        };
        let Some(deleted_version) = parse_paint_integer(deleted_version) else {
            return false;
        };
        let removed = self
            .paint
            .remove_object(table_id, revision, object_id, deleted_version);
        if removed {
            self.remove_paint_object_buffers(table_id, object_id);
        }
        removed
    }

    #[wasm_bindgen]
    pub fn paint_hit_test_object(
        &self,
        world_x: f32,
        world_y: f32,
        tolerance: f32,
    ) -> Option<String> {
        let world_tolerance = tolerance.max(0.0) / (self.camera.zoom as f32).max(f32::EPSILON);
        self.paint
            .hit_test_object(world_x, world_y, world_tolerance)
    }

    #[wasm_bindgen]
    pub fn paint_hit_test_handle(
        &self,
        object_id: &str,
        world_x: f32,
        world_y: f32,
        tolerance: f32,
    ) -> Option<String> {
        let world_tolerance = tolerance.max(0.0) / (self.camera.zoom as f32).max(f32::EPSILON);
        self.paint.hit_test_handle(
            object_id,
            world_x,
            world_y,
            world_tolerance,
            28.0 / (self.camera.zoom as f32).max(f32::EPSILON),
        )
    }

    #[wasm_bindgen]
    pub fn paint_select_object(&mut self, object_id: &str) -> bool {
        self.paint.select_object(object_id)
    }

    #[wasm_bindgen]
    pub fn paint_select_objects(&mut self, ids_json: &str) -> bool {
        self.paint.select_objects_json(ids_json)
    }

    #[wasm_bindgen]
    pub fn paint_clear_object_selection(&mut self) {
        self.paint.clear_object_selection();
    }

    #[wasm_bindgen]
    pub fn paint_selected_object_id(&self) -> Option<String> {
        self.paint.selected_object_id()
    }

    #[wasm_bindgen]
    pub fn selection_set_frame(&mut self, table_id: &str, coordinates: Vec<f32>) -> bool {
        let accepted = self.paint.set_selection_frame(table_id, &coordinates);
        if accepted {
            // Retain selected member outlines, but the shared frame owns handles.
            self.input.selected_sprite_id = None;
        }
        accepted
    }

    #[wasm_bindgen]
    pub fn selection_clear_frame(&mut self) {
        self.paint.clear_selection_frame();
    }

    #[wasm_bindgen]
    pub fn selection_hit_test_frame(&self, x: f32, y: f32, tolerance: f32) -> Option<String> {
        let zoom = (self.camera.zoom as f32).max(f32::EPSILON);
        self.paint
            .hit_test_selection_frame(x, y, tolerance.max(0.0) / zoom, 28.0 / zoom)
    }

    #[wasm_bindgen]
    pub fn selection_preview_transform(
        &mut self,
        sprite_id: &str,
        x: f64,
        y: f64,
        sx: f64,
        sy: f64,
        degrees: f64,
    ) -> bool {
        let Some((sprite, layer)) = self.layer_manager.find_sprite(sprite_id) else {
            return false;
        };
        if self.table_manager.get_active_table_id().as_deref() != Some(&sprite.table_id) {
            return false;
        }
        let obstacle = layer == "obstacles";
        let changed = self
            .layer_manager
            .preview_sprite_transform(sprite_id, x, y, sx, sy, degrees);
        if changed && obstacle {
            self.mark_occlusion_dirty();
        }
        changed
    }

    #[wasm_bindgen]
    pub fn paint_object_revision(&self) -> f64 {
        self.paint.object_revision() as f64
    }

    #[wasm_bindgen]
    pub fn paint_object_count(&self) -> usize {
        self.paint.object_count()
    }

    #[wasm_bindgen]
    pub fn paint_object_mesh_rebuild_count(&self) -> f64 {
        self.paint.object_mesh_rebuild_count() as f64
    }

    #[wasm_bindgen]
    pub fn paint_set_draft(&mut self, table_id: &str, key: &str, draft_json: &str) -> bool {
        self.paint.set_draft_json(table_id, key, draft_json)
    }

    #[wasm_bindgen]
    pub fn paint_clear_draft(&mut self, key: &str) -> bool {
        self.paint.clear_draft(key)
    }

    #[wasm_bindgen]
    pub fn paint_clear_drafts(&mut self) {
        self.paint.clear_drafts();
    }

    #[wasm_bindgen]
    pub fn paint_draft_count(&self) -> usize {
        self.paint.draft_count()
    }

    // Background color
    pub fn set_background_color(&mut self, hex: &str) {
        if let Some(color) = super::parse_hex_color(hex) {
            self.background_color = [color.r, color.g, color.b, 1.0];
        }
    }
}

impl RenderEngine {
    fn clear_paint_object_buffers(&self, table_id: &str, object_json: &str) {
        let Ok(object) = serde_json::from_str::<crate::paint_scene::PaintObject>(object_json)
        else {
            return;
        };
        self.remove_paint_object_buffers(table_id, &object.id);
    }

    fn remove_paint_object_buffers(&self, table_id: &str, object_id: &str) {
        let prefix = format!("paint:{table_id}:{object_id}");
        self.renderer.clear_cached_triangles_with_prefix(&prefix);
    }
}

fn parse_paint_integer(value: f64) -> Option<u64> {
    const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
    (value.is_finite() && value >= 0.0 && value <= MAX_SAFE_INTEGER && value.fract() == 0.0)
        .then(|| value as u64)
}
