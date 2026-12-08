/*
 * Copyright (c) Huawei Technologies Co., Ltd. 2026-2026. All rights reserved.
 */

package com.huawei.cloudsop.genui.core.prompt.characterize;

import java.util.List;

/**
 * The result of characterizing a host-data value: a same-shape, possibly-downsampled {@code sample}
 * tree suitable for prompt embedding, paired with the inferred {@code shape} schema tree and any
 * extracted full-dataset {@code ranges}.
 *
 * <p>{@code shape} may be {@code null} when sample/schema characterization did not run
 * (pass-through case), while {@code ranges} may still contain extracted value ranges when insights
 * are enabled.
 *
 * @param sample the possibly-downsampled tree, or the original value when the gate passed through
 * @param shape the inferred schema, or {@code null} when characterization did not run
 * @param ranges full-dataset value ranges extracted during traversal; empty when none or disabled
 * @since 2026
 */
public record Characterized(Object sample, ShapeNode shape, List<DataValueRange> ranges) {
    /** Defensively copies {@code ranges} into an immutable list. */
    public Characterized {
        ranges = ranges == null ? List.of() : List.copyOf(ranges);
    }

    /**
     * Backward-compatible 2-argument constructor without extracted value ranges.
     *
     * @param sample the sampled or original tree
     * @param shape the inferred schema or {@code null}
     */
    public Characterized(Object sample, ShapeNode shape) {
        this(sample, shape, List.of());
    }
}
