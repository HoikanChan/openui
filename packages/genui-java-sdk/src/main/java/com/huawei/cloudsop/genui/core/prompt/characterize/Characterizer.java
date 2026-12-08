/*
 * Copyright (c) Huawei Technologies Co., Ltd. 2026-2026. All rights reserved.
 */

package com.huawei.cloudsop.genui.core.prompt.characterize;

import com.huawei.cloudsop.genui.core.Json;

import java.util.Map;

/**
 * Entry point for the characterization and value-range insights pipeline: decides whether a
 * host-data map warrants {@link ShapeWalker} downsampling and/or full-dataset value-range
 * extraction.
 *
 * @since 2026
 */
public final class Characterizer {
    private Characterizer() {}

    /**
     * Runs the characterization gate and full-dataset value-range extraction over a raw host-data
     * map.
     *
     * <ol>
     *   <li>{@code raw == null || raw.isEmpty()} → pass-through: {@code sample = raw}, {@code shape
     *       = null}, {@code ranges = []}.
     *   <li>When {@code cfg.enabled() && Json.stringify(raw).length() > cfg.triggerBytes()}, runs a
     *       single {@link ShapeWalker} pass producing downsampled {@code sample}, {@link
     *       ShapeNode}, and (when {@code cfg.insightsEnabled()}) full-dataset {@link
     *       DataValueRange} entries (omitting duplicate enum entries already listed in the TS
     *       sidecar).
     *   <li>Otherwise, leaves {@code sample = raw} and {@code shape = null} unchanged; when {@code
     *       cfg.insightsEnabled()} is {@code true}, performs a lightweight non-truncating traversal
     *       to extract full-dataset {@link DataValueRange} entries (including enums).
     * </ol>
     *
     * @param raw the raw data-model map to inspect; {@code null} or empty passes through unchanged
     * @param cfg the gate, sampling, and insights configuration; must not be {@code null}
     * @return the sample/shape/ranges bundle
     */
    public static Characterized characterize(Map<String, Object> raw, CharacterizationConfig cfg) {
        if (raw == null || raw.isEmpty()) {
            return new Characterized(raw, null);
        }
        boolean shouldCharacterize =
                cfg.enabled() && Json.stringify(raw).length() > cfg.triggerBytes();
        if (shouldCharacterize) {
            return ShapeWalker.walkWithOptions(raw, cfg, true, cfg.insightsEnabled(), false);
        }
        if (cfg.insightsEnabled()) {
            return ShapeWalker.walkWithOptions(raw, cfg, false, true, true);
        }
        return new Characterized(raw, null);
    }
}
