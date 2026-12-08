/*
 * Copyright (c) Huawei Technologies Co., Ltd. 2026-2026. All rights reserved.
 */

package com.huawei.cloudsop.genui.core.prompt.characterize;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.huawei.cloudsop.genui.core.GenerationSdk;
import com.huawei.cloudsop.genui.core.contract.DataModelSpec;
import com.huawei.cloudsop.genui.core.contract.GenerationContractLoader;
import com.huawei.cloudsop.genui.core.prompt.GenUIPromptRequest;
import com.huawei.cloudsop.genui.core.validation.DefaultOpenuiLangValidator;
import com.huawei.cloudsop.genui.core.validation.ValidationRequest;
import com.huawei.cloudsop.genui.core.validation.ValidationResult;
import com.huawei.cloudsop.genui.core.validation.ValidationStatus;

import org.junit.jupiter.api.Test;

import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

class DataInsightsTest {

    private static final Clock FIXED_CLOCK =
            Clock.fixed(Instant.parse("2026-12-08T10:00:00Z"), ZoneOffset.UTC);

    @Test
    void smallDataTriggersValueRangeInsightsWithoutTruncatingJsonOrAddingTsSidecar() {
        List<Object> metrics =
                List.of(
                        row(1L, 1710000000000L, 20.0d, "cn-east", 100L),
                        row(2L, 1710086400000L, 65.5d, "cn-north", 100L),
                        row(3L, 1710172800000L, 80.0d, "cn-east", 100L),
                        row(4L, 1710259200000L, 42.0d, "cn-north", 100L));
        LinkedHashMap<String, Object> raw = new LinkedHashMap<>();
        raw.put("metrics", metrics);
        raw.put("updatedAt", 1710259200000L);

        GenerationSdk sdk = GenerationSdk.builder().clock(FIXED_CLOCK).build();
        String prompt =
                sdk.assemblePrompt(
                                new GenUIPromptRequest(
                                        null,
                                        new DataModelSpec("Metrics", raw),
                                        List.of(),
                                        null,
                                        null,
                                        null,
                                        null))
                        .prompt();

        // Small data: full JSON kept, no TS sidecar, but full-dataset ranges included (with enums).
        assertFalse(prompt.contains("Data shape (full dataset):"));
        assertTrue(
                prompt.contains(
                        "Data value ranges (full dataset, reference date UTC: 2026-12-08):"));
        assertTrue(
                prompt.contains(
                        "- `data.metrics[].ts` (time, n=4): `1710000000000` .. `1710259200000`"
                                + " (UTC ref: 2024-03-09T16:00:00Z .. 2024-03-12T16:00:00Z,"
                                + " span 3d)"));
        assertTrue(prompt.contains("- `data.metrics[].cpu` (number, n=4): `20` .. `80`"));
        assertTrue(prompt.contains("- `data.metrics[].region` (enum): \"cn-east\", \"cn-north\""));
        assertTrue(
                prompt.contains(
                        "- `data.updatedAt` (time): `1710259200000` (UTC ref:"
                                + " 2024-03-12T16:00:00Z)"));
        assertFalse(prompt.contains("render via `@FormatDate"));

        // ID column and constant column must be filtered out.
        assertFalse(prompt.contains("data.metrics[].id"));
        assertFalse(prompt.contains("data.metrics[].constantVal"));

        // Accompanying rules present; small data must NOT emit the truncation warning.
        assertFalse(prompt.contains("Sample JSON above may be truncated"));
        assertTrue(
                prompt.contains("- Citing the numeric ranges above in summary text is allowed."));
        assertTrue(prompt.contains("@FormatDate(<rawTs>, \"dateTime\")"));
        assertTrue(prompt.contains("NEVER copy the UTC reference text into UI output"));
        assertTrue(prompt.contains("do NOT describe past dates as \"recent\""));
    }

    @Test
    void largeDataProducesTsSidecarAndInsightsInOnePassWithoutDuplicatingEnums() {
        List<Object> rows = new ArrayList<>();
        String[] regions = {"cn-east", "cn-north", "cn-south"};
        for (int i = 0; i < 60; i++) {
            LinkedHashMap<String, Object> item = new LinkedHashMap<>();
            item.put("id", (long) i);
            item.put("ts", 1710000000000L + i * 3_600_000L);
            item.put("cpu", i == 45 ? 18.5d : 60.0d + (i % 20));
            item.put("region", regions[i % regions.length]);
            item.put("note", "long-description-padding-to-exceed-2kb-threshold-" + i);
            rows.add(item);
        }
        Map<String, Object> raw = Map.of("metrics", rows);

        GenerationSdk sdk = GenerationSdk.builder().clock(FIXED_CLOCK).build();
        String prompt =
                sdk.assemblePrompt(
                                new GenUIPromptRequest(
                                        null,
                                        new DataModelSpec("Large metrics", raw),
                                        List.of(),
                                        null,
                                        null,
                                        null,
                                        null))
                        .prompt();

        // Large data: TS sidecar present and contains enum union; insights shows full range
        // (including row 45 outside the 3-row sample) without duplicating the enum list.
        assertTrue(prompt.contains("Data shape (full dataset):"));
        assertTrue(prompt.contains("Sample JSON above may be truncated"));
        assertTrue(prompt.contains("\"cn-east\" | \"cn-north\" | \"cn-south\""));
        assertTrue(prompt.contains("- `data.metrics[].cpu` (number, n=60): `18.5` .. `79`"));
        assertFalse(prompt.contains("`data.metrics[].region` (enum)"));
    }

    @Test
    void extractsTupleArraysScalarArraysAndNestedStructures() {
        LinkedHashMap<String, Object> raw = new LinkedHashMap<>();
        raw.put(
                "points",
                List.of(
                        List.of(1710000000000L, 12.5d),
                        List.of(1710003600000L, 88.25d),
                        List.of(1710007200000L, 45.0d)));
        raw.put(
                "isoPoints",
                List.of(List.of("2026-03-10T08:00:00Z", 5), List.of("2026-03-10T10:00:00Z", 25)));
        raw.put("timestamps", List.of(1710000000L, 1710086400L));
        raw.put("scores", List.of(20, 65, 80));
        raw.put(
                "groups",
                List.of(
                        Map.of(
                                "name",
                                "g1",
                                "meta",
                                Map.of("createdAt", "2026-01-05T00:00:00Z"),
                                "items",
                                List.of(Map.of("latency", 10), Map.of("latency", 40))),
                        Map.of(
                                "name",
                                "g2",
                                "meta",
                                Map.of("createdAt", "2026-01-10T00:00:00Z"),
                                "items",
                                List.of(Map.of("latency", 95)))));

        Characterized characterized =
                Characterizer.characterize(raw, CharacterizationConfig.defaults());
        String rendered = DataInsightsRenderer.render(characterized.ranges(), FIXED_CLOCK);
        assertNotNull(rendered);

        // Epoch tuple [0] and [1], same-day span shows full UTC timestamp ref.
        assertTrue(
                rendered.contains(
                        "- `data.points[][0]` (time, n=3): `1710000000000` .. `1710007200000`"
                                + " (UTC ref: 2024-03-09T16:00:00Z .. 2024-03-09T18:00:00Z,"
                                + " span 2h)"),
                rendered);
        assertTrue(rendered.contains("- `data.points[][1]` (number, n=3): `12.5` .. `88.25`"));

        // ISO tuple.
        assertTrue(rendered.contains("- `data.isoPoints[][0]` (time, n=2):"));
        assertTrue(rendered.contains("- `data.isoPoints[][1]` (number, n=2): `5` .. `25`"));

        // Pure scalar arrays.
        assertTrue(
                rendered.contains(
                        "- `data.timestamps[]` (time, n=2): `1710000000` .. `1710086400`"));
        assertTrue(rendered.contains("- `data.scores[]` (number, n=3): `20` .. `80`"));

        // Nested object field and nested array column aggregated across parent rows.
        assertTrue(
                rendered.contains(
                        "- `data.groups[].meta.createdAt` (time, n=2): `\"2026-01-05T00:00:00Z\"`"),
                rendered);
        assertTrue(
                rendered.contains("- `data.groups[].items[].latency` (number, n=3): `10` .. `95`"),
                rendered);
    }

    @Test
    void localDateAndNonTemporalPayloadsOmitUnneededFormatDateRules() {
        Map<String, Object> dateOnly =
                Map.of(
                        "events",
                        List.of(
                                Map.of("day", "2026-03-01", "val", 10),
                                Map.of("day", "2026-03-05", "val", 30)));
        String dateRendered =
                DataInsightsRenderer.render(
                        Characterizer.characterize(dateOnly, CharacterizationConfig.defaults())
                                .ranges(),
                        FIXED_CLOCK);
        assertNotNull(dateRendered);
        assertTrue(
                dateRendered.contains(
                        "- `data.events[].day` (date, n=2): `\"2026-03-01\"` .. `\"2026-03-05\"`"
                                + " (span 4d)"));
        assertTrue(dateRendered.contains("reference date UTC: 2026-12-08"));
        assertFalse(dateRendered.contains("NEVER copy the UTC reference text"));

        Map<String, Object> numericOnly =
                Map.of("series", List.of(Map.of("cpu", 10), Map.of("cpu", 90)));
        String numericRendered =
                DataInsightsRenderer.render(
                        Characterizer.characterize(numericOnly, CharacterizationConfig.defaults())
                                .ranges(),
                        FIXED_CLOCK);
        assertNotNull(numericRendered);
        assertTrue(numericRendered.startsWith("Data value ranges (full dataset):\n"));
        assertFalse(numericRendered.contains("reference date UTC"));
        assertFalse(numericRendered.contains("@FormatDate"));
    }

    @Test
    void respectsToggleCapsAndZeroSideEffectsOnTrivialData() {
        Map<String, Object> trivial = Map.of("orders", List.of(Map.of("id", 1L)));
        Characterized trivialResult =
                Characterizer.characterize(trivial, CharacterizationConfig.defaults());
        assertTrue(trivialResult.ranges().isEmpty());
        assertNull(DataInsightsRenderer.render(trivialResult.ranges(), FIXED_CLOCK));

        // insightsEnabled=false disables insights even when data has ranges.
        Map<String, Object> data = Map.of("rows", List.of(Map.of("cpu", 10), Map.of("cpu", 90)));
        CharacterizationConfig disabledInsights =
                CharacterizationConfig.builder().insightsEnabled(false).build();
        assertTrue(Characterizer.characterize(data, disabledInsights).ranges().isEmpty());

        // enabled=false (disables sampling) still extracts insights when insightsEnabled=true.
        CharacterizationConfig noSampling =
                CharacterizationConfig.builder().enabled(false).insightsEnabled(true).build();
        Characterized noSamplingResult = Characterizer.characterize(data, noSampling);
        assertNull(noSamplingResult.shape());
        assertEquals(1, noSamplingResult.ranges().size());

        // Max entries cap is enforced.
        LinkedHashMap<String, Object> wideRow1 = new LinkedHashMap<>();
        LinkedHashMap<String, Object> wideRow2 = new LinkedHashMap<>();
        for (int i = 0; i < 30; i++) {
            wideRow1.put("metric" + i, i);
            wideRow2.put("metric" + i, i + 10);
        }
        CharacterizationConfig capped =
                CharacterizationConfig.builder().insightsMaxEntries(5).build();
        assertEquals(
                5,
                Characterizer.characterize(Map.of("rows", List.of(wideRow1, wideRow2)), capped)
                        .ranges()
                        .size());
    }

    @Test
    void validatorAcceptsFormatDateLiteralConcatenationInCardHeaderSubtitle() {
        String dsl =
                "root = Card([header, chart])\n"
                        + "header = CardHeader(\"CPU 趋势\", @FormatDate(1710000000000, \"date\") +"
                        + " \" ~ \" + @FormatDate(1710259200000, \"date\") + \"（范围 20 ~ 80）\")\n"
                        + "chart = LineChart(data.metrics.ts, [Series(\"CPU\", data.metrics.cpu)])";
        Map<String, Object> data =
                Map.of(
                        "metrics",
                        List.of(
                                Map.of("ts", 1710000000000L, "cpu", 20.0d),
                                Map.of("ts", 1710259200000L, "cpu", 80.0d)));

        ValidationResult result =
                DefaultOpenuiLangValidator.INSTANCE.validate(
                        ValidationRequest.builder()
                                .dsl(dsl)
                                .contract(GenerationContractLoader.loadDefault())
                                .dataModel(data)
                                .build());

        assertEquals(ValidationStatus.VALID, result.status(), () -> "issues: " + result.issues());
        assertTrue(result.issues().isEmpty(), () -> "issues: " + result.issues());
    }

    private static Map<String, Object> row(
            long id, long ts, double cpu, String region, long constantVal) {
        LinkedHashMap<String, Object> map = new LinkedHashMap<>();
        map.put("id", id);
        map.put("ts", ts);
        map.put("cpu", cpu);
        map.put("region", region);
        map.put("constantVal", constantVal);
        return map;
    }
}
