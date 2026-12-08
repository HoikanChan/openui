/*
 * Copyright (c) Huawei Technologies Co., Ltd. 2026-2026. All rights reserved.
 */

package com.huawei.cloudsop.genui.core.prompt.characterize;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import org.junit.jupiter.api.Test;

import java.time.Instant;

class TemporalParserTest {

    @Test
    void parsesEpochMillisAndSecondsAndRejectsOutOfRangeOrFractional() {
        TemporalParser.ParsedTemporal millis = TemporalParser.parseEpoch(1710000000000L);
        assertNotNull(millis);
        assertEquals(TemporalKind.EPOCH_MILLIS, millis.kind());
        assertEquals(Instant.ofEpochMilli(1710000000000L), millis.instant());
        assertTrue(millis.kind().requiresFormatDate());

        TemporalParser.ParsedTemporal seconds = TemporalParser.parseEpoch(1710000000L);
        assertNotNull(seconds);
        assertEquals(TemporalKind.EPOCH_SECONDS, seconds.kind());
        assertEquals(Instant.ofEpochSecond(1710000000L), seconds.instant());
        assertTrue(seconds.kind().requiresFormatDate());

        // Port numbers, small IDs, pre-2000, post-2100, and fractional values must be rejected.
        assertNull(TemporalParser.parseEpoch(8080));
        assertNull(TemporalParser.parseEpoch(100000L));
        assertNull(TemporalParser.parseEpoch(946_684_799L));
        assertNull(TemporalParser.parseEpoch(4_102_444_801_000L));
        assertNull(TemporalParser.parseEpoch(1710000000.5d));
    }

    @Test
    void parsesHighFrequencyTemporalStringsAndRejectsAmbiguousFormats() {
        TemporalParser.ParsedTemporal isoZ = TemporalParser.parseString("2026-11-24T14:22:00Z");
        assertNotNull(isoZ);
        assertEquals(TemporalKind.ISO_ZONED, isoZ.kind());
        assertTrue(isoZ.kind().requiresFormatDate());
        assertEquals(Instant.parse("2026-11-24T14:22:00Z"), isoZ.instant());

        TemporalParser.ParsedTemporal isoOffset =
                TemporalParser.parseString("2026-11-24T22:22:00+08:00");
        assertNotNull(isoOffset);
        assertEquals(TemporalKind.ISO_ZONED, isoOffset.kind());
        assertEquals(Instant.parse("2026-11-24T14:22:00Z"), isoOffset.instant());

        TemporalParser.ParsedTemporal localDate = TemporalParser.parseString("2026-12-10");
        assertNotNull(localDate);
        assertEquals(TemporalKind.LOCAL_DATE, localDate.kind());
        assertFalse(localDate.kind().requiresFormatDate());

        TemporalParser.ParsedTemporal localDateTime =
                TemporalParser.parseString("2026-03-10 08:30:00");
        assertNotNull(localDateTime);
        assertEquals(TemporalKind.LOCAL_DATE_TIME, localDateTime.kind());
        assertFalse(localDateTime.kind().requiresFormatDate());

        // Ambiguous / non-date formats must never trigger false positives.
        assertNull(TemporalParser.parseString("11-01"));
        assertNull(TemporalParser.parseString("2026-Q1"));
        assertNull(TemporalParser.parseString("Sat"));
        assertNull(TemporalParser.parseString("Last 30 days"));
        assertNull(TemporalParser.parseString("Nov 24, 2026"));
        assertNull(TemporalParser.parseString("2026-02-31"));
    }

    @Test
    void classifiesTimeAndIdFieldNamesAccurately() {
        assertTrue(TemporalParser.isTimeFieldName("ts"));
        assertTrue(TemporalParser.isTimeFieldName("timestamp"));
        assertTrue(TemporalParser.isTimeFieldName("createdAt"));
        assertTrue(TemporalParser.isTimeFieldName("start_time"));
        assertTrue(TemporalParser.isTimeFieldName("reportDate"));
        assertTrue(TemporalParser.isTimeFieldName("采集时间"));

        // Duration/metric fields must not be misclassified as timestamps.
        assertFalse(TemporalParser.isTimeFieldName("durationMs"));
        assertFalse(TemporalParser.isTimeFieldName("elapsedSeconds"));
        assertFalse(TemporalParser.isTimeFieldName("timeout"));
        assertFalse(TemporalParser.isTimeFieldName("cpu"));
        assertFalse(TemporalParser.isTimeFieldName("处理时长"));

        assertTrue(TemporalParser.isIdFieldName("id"));
        assertTrue(TemporalParser.isIdFieldName("orderId"));
        assertTrue(TemporalParser.isIdFieldName("ne_id"));
        assertTrue(TemporalParser.isIdFieldName("statusCode"));
        assertTrue(TemporalParser.isIdFieldName("port"));
        assertFalse(TemporalParser.isIdFieldName("cpu"));
        assertFalse(TemporalParser.isIdFieldName("revenue"));
    }
}
