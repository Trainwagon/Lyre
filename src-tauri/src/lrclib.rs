use crate::models::{LyricLine, LyricWord, LyricsPayload, LyricsStatus, TrackInfo};
use crate::store::{read_cached_lyrics, write_cached_lyrics, CachedLyrics, LYRICS_CACHE_VERSION};
use serde::Deserialize;
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

const LRCLIB_BASE: &str = "https://lrclib.net/api";
// ponytail: single live public LyricsPlus mirror; if it goes down, 4s timeout falls back cleanly to LRCLIB.
const LYRICSPLUS_BASE: &str = "https://lyricsplus.binimum.org";
const USER_AGENT: &str = "Lyre/0.1.0 (desktop synced lyrics)";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QueryCandidate {
    pub artist: String,
    pub title: String,
    pub album: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LrcLibRecord {
    pub track_name: Option<String>,
    pub artist_name: Option<String>,
    pub duration: Option<f64>,
    pub instrumental: Option<bool>,
    pub plain_lyrics: Option<String>,
    pub synced_lyrics: Option<String>,
}

fn is_noise_bracket(inner: &str) -> bool {
    let lower = inner.trim().to_ascii_lowercase();
    const KEYWORDS: &[&str] = &[
        "official",
        "lyric",
        "lyrics",
        "audio",
        "video",
        "visualizer",
        "music video",
        "remaster",
        "feat.",
        "feat ",
        "ft.",
        "ft ",
        "prod.",
        "prod ",
        "topic",
        "4k",
        "hd",
        "hq",
        "mv",
        "m/v",
        "explicit",
        "clean version",
        "radio edit",
        "live",
    ];
    if lower.starts_with("with ") {
        return true;
    }
    KEYWORDS.iter().any(|kw| lower.contains(kw))
}

fn strip_noise_brackets(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let chars: Vec<char> = input.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if ch == '(' || ch == '[' {
            let close = if ch == '(' { ')' } else { ']' };
            if let Some(rel_end) = chars[i + 1..].iter().position(|&c| c == close) {
                let end = i + 1 + rel_end;
                let inner: String = chars[i + 1..end].iter().collect();
                if is_noise_bracket(&inner) {
                    i = end + 1;
                    continue;
                }
            }
        }
        out.push(ch);
        i += 1;
    }
    collapse_spaces(&out)
}

fn strip_inline_feat(input: &str) -> String {
    let lower = input.to_ascii_lowercase();
    for marker in [" feat. ", " feat ", " ft. ", " ft "] {
        if let Some(idx) = lower.find(marker) {
            return collapse_spaces(&input[..idx]);
        }
    }
    collapse_spaces(input)
}

fn collapse_spaces(input: &str) -> String {
    input.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn clean_artist_name(raw: &str) -> String {
    let mut s = raw.trim().to_string();
    for suffix in [" - Topic", " – Topic", " — Topic"] {
        if let Some(stripped) = s.strip_suffix(suffix) {
            s = stripped.to_string();
        }
    }
    if s.ends_with("VEVO") && s.len() > 4 {
        s = s[..s.len() - 4].to_string();
    }
    strip_inline_feat(&strip_noise_brackets(&s))
}

fn split_primary_artist(artist: &str) -> String {
    let mut best = artist;
    for sep in [", ", " & ", " / ", " x ", " X "] {
        if let Some((head, _)) = best.split_once(sep) {
            if !head.trim().is_empty() {
                best = head;
            }
        }
    }
    collapse_spaces(best)
}

fn split_artist_title(raw_title: &str) -> Option<(String, String)> {
    for sep in [" - ", " – ", " — ", " | "] {
        if let Some((left, right)) = raw_title.split_once(sep) {
            let artist = clean_artist_name(left);
            let title = strip_inline_feat(&strip_noise_brackets(right));
            if !artist.is_empty() && !title.is_empty() {
                return Some((artist, title));
            }
        }
    }
    None
}

pub fn clean_metadata(raw_title: &str, raw_artist: &str, raw_album: &str) -> Vec<QueryCandidate> {
    let mut candidates = Vec::new();
    let mut seen = HashSet::new();

    let cleaned_album = strip_noise_brackets(raw_album);

    let mut push_unique = |artist: String, title: String, album: String| {
        let artist = collapse_spaces(&artist);
        let title = collapse_spaces(&title);
        if title.is_empty() {
            return;
        }
        let key = format!(
            "{}|{}",
            artist.to_ascii_lowercase(),
            title.to_ascii_lowercase()
        );
        if seen.insert(key) {
            candidates.push(QueryCandidate {
                artist,
                title,
                album,
            });
        }
    };

    // Prioritize "Artist - Title" parsed from YouTube/video titles because SMTC artist is often the uploader channel.
    if let Some((split_artist, split_title)) = split_artist_title(raw_title) {
        let primary = split_primary_artist(&split_artist);
        push_unique(split_artist, split_title.clone(), String::new());
        push_unique(primary, split_title, String::new());
    }

    let cleaned_artist = clean_artist_name(raw_artist);
    let cleaned_title = strip_inline_feat(&strip_noise_brackets(raw_title));
    if !cleaned_artist.is_empty() {
        push_unique(cleaned_artist.clone(), cleaned_title.clone(), cleaned_album);
        let primary = split_primary_artist(&cleaned_artist);
        push_unique(primary, cleaned_title, String::new());
    } else {
        push_unique(String::new(), cleaned_title, String::new());
    }

    candidates
}

fn parse_timestamp_body(tag: &str) -> Option<u64> {
    let (mins_str, sec_part) = tag.split_once(':')?;
    let mins: u64 = mins_str.trim().parse().ok()?;
    let (secs_str, frac_str) = match sec_part.split_once('.') {
        Some((s, f)) => (s, f),
        None => (sec_part, "0"),
    };
    let secs: u64 = secs_str.trim().parse().ok()?;
    if secs >= 60 {
        return None;
    }
    let frac_trim = frac_str.trim();
    if frac_trim.is_empty() || !frac_trim.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let ms = match frac_trim.len() {
        1 => frac_trim.parse::<u64>().ok()? * 100,
        2 => frac_trim.parse::<u64>().ok()? * 10,
        _ => frac_trim[..3].parse::<u64>().ok()?,
    };
    Some(mins * 60_000 + secs * 1_000 + ms)
}

fn parse_enhanced_words(body: &str) -> (String, Option<Vec<LyricWord>>) {
    if !body.contains('<') {
        return (body.trim().to_string(), None);
    }

    let mut words = Vec::new();
    let mut plain_parts = Vec::new();
    let mut rest = body;
    let mut found_tag = false;

    while let Some(start) = rest.find('<') {
        let before = &rest[..start];
        if !before.trim().is_empty() && !found_tag {
            plain_parts.push(before.trim().to_string());
        }
        let after_lt = &rest[start + 1..];
        if let Some(end) = after_lt.find('>') {
            let tag = &after_lt[..end];
            if let Some(time_ms) = parse_timestamp_body(tag) {
                found_tag = true;
                let tail = &after_lt[end + 1..];
                let next_tag = tail.find('<').unwrap_or(tail.len());
                let word_text = tail[..next_tag].trim();
                if !word_text.is_empty() {
                    words.push(LyricWord {
                        time_ms,
                        text: word_text.to_string(),
                    });
                    plain_parts.push(word_text.to_string());
                }
                rest = &tail[next_tag..];
                continue;
            }
        }
        // Not a valid timestamp tag; keep literal text.
        plain_parts.push("<".to_string());
        rest = after_lt;
    }

    if !rest.trim().is_empty() && !found_tag {
        plain_parts.push(rest.trim().to_string());
    }

    if found_tag && !words.is_empty() {
        (plain_parts.join(" "), Some(words))
    } else {
        (body.trim().to_string(), None)
    }
}

fn parse_offset_tag(tag: &str) -> Option<i64> {
    let (key, val) = tag.split_once(':')?;
    if key.trim().eq_ignore_ascii_case("offset") {
        val.trim().parse::<i64>().ok()
    } else {
        None
    }
}

pub fn parse_lrc(raw: &str) -> Vec<LyricLine> {
    let mut lines = Vec::new();
    let mut lrc_offset_ms: i64 = 0;

    for raw_line in raw.lines() {
        let mut cursor = raw_line.trim();
        let mut timestamps = Vec::new();

        while cursor.starts_with('[') {
            let Some(close) = cursor.find(']') else {
                break;
            };
            let tag = &cursor[1..close];
            if let Some(ms) = parse_timestamp_body(tag) {
                timestamps.push(ms);
                cursor = cursor[close + 1..].trim_start();
            } else {
                if let Some(off) = parse_offset_tag(tag) {
                    lrc_offset_ms = off.clamp(-30_000, 30_000);
                }
                timestamps.clear();
                break;
            }
        }

        if timestamps.is_empty() {
            continue;
        }

        let (text, words) = parse_enhanced_words(cursor);
        for time_ms in timestamps {
            lines.push(LyricLine {
                time_ms,
                end_ms: None,
                text: text.clone(),
                words: words.clone(),
            });
        }
    }

    if lrc_offset_ms != 0 {
        // Standard LRC [offset:+X] shifts lyrics earlier by X ms (effective time = time - offset).
        let shift = -lrc_offset_ms;
        for line in &mut lines {
            line.time_ms = line.time_ms.saturating_add_signed(shift);
            if let Some(ref mut words) = line.words {
                for w in words {
                    w.time_ms = w.time_ms.saturating_add_signed(shift);
                }
            }
        }
    }

    lines.sort_by_key(|l| l.time_ms);

    // Strip leading/trailing blank instrumental lines while keeping internal blanks as pause cues.
    while lines.first().is_some_and(|l| l.text.is_empty()) {
        lines.remove(0);
    }
    while lines.last().is_some_and(|l| l.text.is_empty()) {
        lines.pop();
    }

    lines
}

fn normalized_tokens(text: &str) -> HashSet<String> {
    text.to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|t| !t.is_empty())
        .map(str::to_string)
        .collect()
}

fn normalized_compact(text: &str) -> String {
    text.to_lowercase()
        .chars()
        .filter(|c| c.is_alphanumeric())
        .collect()
}

fn text_match_score(a: &str, b: &str) -> (f64, bool) {
    let ta = normalized_tokens(a);
    let tb = normalized_tokens(b);
    if ta.is_empty() || tb.is_empty() {
        return (0.0, false);
    }
    let inter = ta.intersection(&tb).count() as f64;
    if inter > 0.0 {
        let union = ta.union(&tb).count() as f64;
        let containment = inter / (ta.len().min(tb.len()) as f64);
        return ((inter / union).max(containment * 0.85), true);
    }
    let ca = normalized_compact(a);
    let cb = normalized_compact(b);
    if ca.len() >= 3 && cb.len() >= 3 && (ca.contains(&cb) || cb.contains(&ca)) {
        return (0.75, true);
    }
    (0.0, false)
}

pub fn score_candidate(
    item: &LrcLibRecord,
    target: &QueryCandidate,
    duration_sec: Option<f64>,
) -> Option<f64> {
    if item.instrumental.unwrap_or(false)
        && item.synced_lyrics.as_deref().unwrap_or("").trim().is_empty()
        && item.plain_lyrics.as_deref().unwrap_or("").trim().is_empty()
    {
        return None;
    }

    let has_synced = item
        .synced_lyrics
        .as_deref()
        .is_some_and(|s| !s.trim().is_empty());
    let has_plain = item
        .plain_lyrics
        .as_deref()
        .is_some_and(|s| !s.trim().is_empty());
    if !has_synced && !has_plain {
        return None;
    }

    let rec_title = item.track_name.as_deref().unwrap_or("");
    let rec_artist = item.artist_name.as_deref().unwrap_or("");

    let (title_score, title_ok) = text_match_score(rec_title, &target.title);
    if !title_ok {
        return None;
    }

    let artist_score = if !target.artist.is_empty() {
        let (a_score, artist_ok) = text_match_score(rec_artist, &target.artist);
        if !artist_ok {
            return None;
        }
        a_score
    } else {
        0.0
    };

    let mut score = if has_synced { 100.0 } else { 20.0 };

    if let (Some(item_dur), Some(target_dur)) = (item.duration, duration_sec) {
        if item_dur > 0.0 && target_dur > 0.0 {
            let delta = (item_dur - target_dur).abs();
            if delta > 12.0 {
                return None;
            }
            score += ((12.0 - delta) / 12.0) * 40.0;
            if delta <= 3.0 {
                score += 15.0;
            }
        }
    }

    score += title_score * 50.0;
    score += artist_score * 45.0;

    Some(score)
}

fn record_to_cached(track_key: &str, rec: &LrcLibRecord) -> Option<CachedLyrics> {
    if let Some(synced) = rec.synced_lyrics.as_deref() {
        let lines = parse_lrc(synced);
        if !lines.is_empty() {
            return Some(CachedLyrics {
                version: LYRICS_CACHE_VERSION,
                track_key: track_key.to_string(),
                status: LyricsStatus::Synced,
                lines,
                plain_lyrics: rec.plain_lyrics.clone(),
            });
        }
    }
    if let Some(plain) = rec.plain_lyrics.as_deref() {
        let trimmed = plain.trim();
        if !trimmed.is_empty() {
            return Some(CachedLyrics {
                version: LYRICS_CACHE_VERSION,
                track_key: track_key.to_string(),
                status: LyricsStatus::Plain,
                lines: Vec::new(),
                plain_lyrics: Some(trimmed.to_string()),
            });
        }
    }
    None
}

async fn get_exact(
    client: &reqwest::Client,
    cand: &QueryCandidate,
    duration_sec: Option<u64>,
) -> Result<Option<LrcLibRecord>, reqwest::Error> {
    if cand.artist.is_empty() {
        return Ok(None);
    }
    let mut params: Vec<(&str, String)> = vec![
        ("track_name", cand.title.clone()),
        ("artist_name", cand.artist.clone()),
    ];
    if !cand.album.is_empty() {
        params.push(("album_name", cand.album.clone()));
    }
    if let Some(dur) = duration_sec.filter(|&d| d > 0) {
        params.push(("duration", dur.to_string()));
    }

    let resp = client
        .get(format!("{LRCLIB_BASE}/get"))
        .header(reqwest::header::USER_AGENT, USER_AGENT)
        .query(&params)
        .send()
        .await?;

    if resp.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if !resp.status().is_success() {
        return Ok(None);
    }
    Ok(resp.json::<LrcLibRecord>().await.ok())
}

async fn search_records(
    client: &reqwest::Client,
    params: &[(&str, String)],
) -> Result<Vec<LrcLibRecord>, reqwest::Error> {
    let resp = client
        .get(format!("{LRCLIB_BASE}/search"))
        .header(reqwest::header::USER_AGENT, USER_AGENT)
        .query(params)
        .send()
        .await?;

    if !resp.status().is_success() {
        return Ok(Vec::new());
    }
    Ok(resp.json::<Vec<LrcLibRecord>>().await.unwrap_or_default())
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LyricsPlusMetadata {
    title: Option<String>,
    artist: Option<String>,
    total_duration: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LyricsPlusSyllable {
    time: u64,
    #[serde(default)]
    text: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LyricsPlusLine {
    time: u64,
    #[serde(default)]
    duration: u64,
    #[serde(default)]
    text: String,
    #[serde(default)]
    syllabus: Vec<LyricsPlusSyllable>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LyricsPlusResponse {
    #[serde(rename = "type")]
    sync_type: Option<String>,
    metadata: Option<LyricsPlusMetadata>,
    #[serde(default)]
    lyrics: Vec<LyricsPlusLine>,
}

fn is_cjk_char(ch: char) -> bool {
    matches!(
        ch as u32,
        0x3000..=0x9FFF | 0xAC00..=0xD7AF | 0xF900..=0xFAFF | 0xFF00..=0xFFEF
    )
}

fn merge_syllabus_to_words(syllabus: &[LyricsPlusSyllable]) -> Option<Vec<LyricWord>> {
    if syllabus.is_empty() {
        return None;
    }

    let mut words = Vec::new();
    let mut buf = String::new();
    let mut buf_start: Option<u64> = None;
    let mut buf_is_cjk = false;

    let flush = |words: &mut Vec<LyricWord>,
                 buf: &mut String,
                 buf_start: &mut Option<u64>,
                 buf_is_cjk: &mut bool| {
        let trimmed = buf.trim();
        if !trimmed.is_empty() {
            if let Some(start) = *buf_start {
                words.push(LyricWord {
                    time_ms: start,
                    text: trimmed.to_string(),
                });
            }
        }
        buf.clear();
        *buf_start = None;
        *buf_is_cjk = false;
    };

    for item in syllabus {
        let raw = item.text.as_str();
        if raw.trim().is_empty() {
            flush(&mut words, &mut buf, &mut buf_start, &mut buf_is_cjk);
            continue;
        }
        let item_has_cjk = raw.chars().any(is_cjk_char);
        let starts_ws = raw.chars().next().is_some_and(char::is_whitespace);
        let ends_ws = raw.chars().last().is_some_and(char::is_whitespace);

        if starts_ws || (buf_start.is_some() && buf_is_cjk != item_has_cjk) {
            flush(&mut words, &mut buf, &mut buf_start, &mut buf_is_cjk);
        }

        if buf_start.is_none() {
            buf_start = Some(item.time);
            buf_is_cjk = item_has_cjk;
        }
        buf.push_str(raw.trim());

        if ends_ws {
            flush(&mut words, &mut buf, &mut buf_start, &mut buf_is_cjk);
        } else if buf_is_cjk {
            let ends_punct = buf
                .chars()
                .last()
                .is_some_and(|c| matches!(c, '、' | '。' | '！' | '？' | '…' | ',' | '.' | '!' | '?'));
            if ends_punct || buf.chars().count() >= 4 {
                flush(&mut words, &mut buf, &mut buf_start, &mut buf_is_cjk);
            }
        }
    }
    flush(&mut words, &mut buf, &mut buf_start, &mut buf_is_cjk);

    if words.is_empty() {
        None
    } else {
        Some(words)
    }
}

fn parse_lyricsplus_response(
    resp: &LyricsPlusResponse,
    target: &QueryCandidate,
    duration_sec: Option<f64>,
) -> Option<(Vec<LyricLine>, bool)> {
    if resp.lyrics.is_empty() {
        return None;
    }

    if let Some(meta) = resp.metadata.as_ref() {
        if let Some(meta_title) = meta.title.as_deref().filter(|s| !s.trim().is_empty()) {
            let (_, title_ok) = text_match_score(meta_title, &target.title);
            if !title_ok {
                return None;
            }
        }
        if !target.artist.is_empty() {
            if let Some(meta_artist) = meta.artist.as_deref().filter(|s| !s.trim().is_empty()) {
                let (_, artist_ok) = text_match_score(meta_artist, &target.artist);
                if !artist_ok {
                    return None;
                }
            }
        }
        if let (Some(total_dur), Some(target_dur)) = (meta.total_duration.as_deref(), duration_sec) {
            if let Some(ms) = parse_timestamp_body(total_dur) {
                let dur_s = ms as f64 / 1000.0;
                if dur_s > 0.0 && target_dur > 0.0 && (dur_s - target_dur).abs() > 15.0 {
                    return None;
                }
            }
        }
    }

    let is_word_type = resp
        .sync_type
        .as_deref()
        .is_some_and(|t| t.eq_ignore_ascii_case("word"));

    let mut lines = Vec::with_capacity(resp.lyrics.len());
    let mut any_words = false;
    for item in &resp.lyrics {
        let text = item.text.trim().to_string();
        if text.is_empty() {
            continue;
        }
        let words = if is_word_type || !item.syllabus.is_empty() {
            merge_syllabus_to_words(&item.syllabus)
        } else {
            None
        };
        if words.is_some() {
            any_words = true;
        }
        let end_ms = (item.duration > 0).then(|| item.time.saturating_add(item.duration));
        lines.push(LyricLine {
            time_ms: item.time,
            end_ms,
            text,
            words,
        });
    }

    if lines.is_empty() {
        return None;
    }
    lines.sort_by_key(|l| l.time_ms);
    Some((lines, any_words))
}

async fn fetch_lyricsplus(
    client: &reqwest::Client,
    cand: &QueryCandidate,
    duration_sec: Option<f64>,
    duration_rounded: Option<u64>,
) -> Option<(Vec<LyricLine>, bool)> {
    if cand.artist.is_empty() || cand.title.is_empty() {
        return None;
    }
    let mut params: Vec<(&str, String)> = vec![
        ("title", cand.title.clone()),
        ("artist", cand.artist.clone()),
        ("source", "apple,musixmatch-word".to_string()),
    ];
    if !cand.album.is_empty() {
        params.push(("album", cand.album.clone()));
    }
    if let Some(dur) = duration_rounded.filter(|&d| d > 0) {
        params.push(("duration", dur.to_string()));
    }

    let resp = client
        .get(format!("{LYRICSPLUS_BASE}/v2/lyrics/get"))
        .header(reqwest::header::USER_AGENT, USER_AGENT)
        .timeout(Duration::from_secs(4))
        .query(&params)
        .send()
        .await
        .ok()?;

    if !resp.status().is_success() {
        return None;
    }
    let parsed = resp.json::<LyricsPlusResponse>().await.ok()?;
    parse_lyricsplus_response(&parsed, cand, duration_sec)
}

pub fn local_lyrics_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("lyrics")
}

fn load_local_lrc(
    data_dir: &Path,
    track_key: &str,
    candidates: &[QueryCandidate],
) -> Option<LyricsPayload> {
    let dir = local_lyrics_dir(data_dir);
    let entries = fs::read_dir(&dir).ok()?;

    let mut best_path: Option<(f64, PathBuf)> = None;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("lrc"))
        {
            continue;
        }
        let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };

        for cand in candidates {
            let (title_score, title_ok) = text_match_score(stem, &cand.title);
            if !title_ok {
                continue;
            }
            let artist_score = if !cand.artist.is_empty() {
                let (a_score, a_ok) = text_match_score(stem, &cand.artist);
                if a_ok { a_score } else { 0.0 }
            } else {
                0.0
            };
            // Require either artist match or near-exact title-only filename match.
            if !cand.artist.is_empty() && artist_score == 0.0 && title_score < 0.9 {
                continue;
            }
            let total = title_score * 50.0 + artist_score * 50.0;
            if best_path.as_ref().is_none_or(|(best, _)| total > *best) {
                best_path = Some((total, path.clone()));
            }
        }
    }

    let (_, path) = best_path?;
    let raw = fs::read_to_string(path).ok()?;
    let lines = parse_lrc(&raw);
    if !lines.is_empty() {
        return Some(LyricsPayload {
            track_key: track_key.to_string(),
            status: LyricsStatus::Synced,
            lines,
            plain_lyrics: None,
            error_message: None,
        });
    }
    let trimmed = raw.trim();
    if !trimmed.is_empty() {
        return Some(LyricsPayload {
            track_key: track_key.to_string(),
            status: LyricsStatus::Plain,
            lines: Vec::new(),
            plain_lyrics: Some(trimmed.to_string()),
            error_message: None,
        });
    }
    None
}

pub async fn fetch_lyrics(
    client: &reqwest::Client,
    data_dir: &Path,
    track: &TrackInfo,
    bypass_cache: bool,
) -> LyricsPayload {
    let candidates = clean_metadata(&track.title, &track.artist, &track.album);

    // Local .lrc files in %APPDATA%/Lyre/lyrics/ always take priority over network cache.
    if let Some(local) = load_local_lrc(data_dir, &track.track_key, &candidates) {
        return local;
    }

    if !bypass_cache {
        if let Some(cached) = read_cached_lyrics(data_dir, &track.track_key) {
            return cached.into_payload();
        }
    }

    let duration_sec = (track.duration_ms > 0).then(|| track.duration_ms as f64 / 1000.0);
    let duration_rounded = duration_sec.map(|d| d.round() as u64);

    // 1. Try LyricsPlus (Apple Music / Musixmatch word-synced) first for CapCut-grade word timing.
    let mut lyricsplus_line_fallback: Option<CachedLyrics> = None;
    if let Some(primary) = candidates.iter().find(|c| !c.artist.is_empty() && !c.title.is_empty()) {
        if let Some((lines, has_words)) =
            fetch_lyricsplus(client, primary, duration_sec, duration_rounded).await
        {
            let cached = CachedLyrics {
                version: LYRICS_CACHE_VERSION,
                track_key: track.track_key.clone(),
                status: LyricsStatus::Synced,
                lines,
                plain_lyrics: None,
            };
            if has_words {
                let _ = write_cached_lyrics(data_dir, &cached);
                return cached.into_payload();
            }
            lyricsplus_line_fallback = Some(cached);
        }
    }

    let mut best_plain: Option<CachedLyrics> = None;
    let mut last_net_error: Option<String> = None;

    for cand in &candidates {
        match get_exact(client, cand, duration_rounded).await {
            Ok(Some(rec)) => {
                if score_candidate(&rec, cand, duration_sec).is_some() {
                    if let Some(cached) = record_to_cached(&track.track_key, &rec) {
                        if cached.status == LyricsStatus::Synced {
                            let _ = write_cached_lyrics(data_dir, &cached);
                            return cached.into_payload();
                        }
                        if best_plain.is_none() {
                            best_plain = Some(cached);
                        }
                    }
                }
            }
            Ok(None) => {}
            Err(err) => {
                last_net_error = Some(err.to_string());
            }
        }

        if !cand.artist.is_empty() {
            let structured = [
                ("track_name", cand.title.clone()),
                ("artist_name", cand.artist.clone()),
            ];
            match search_records(client, &structured).await {
                Ok(records) => {
                    if let Some(best) = pick_best_record(&records, cand, duration_sec) {
                        if let Some(cached) = record_to_cached(&track.track_key, best) {
                            if cached.status == LyricsStatus::Synced {
                                let _ = write_cached_lyrics(data_dir, &cached);
                                return cached.into_payload();
                            }
                            if best_plain.is_none() {
                                best_plain = Some(cached);
                            }
                        }
                    }
                }
                Err(err) => {
                    last_net_error = Some(err.to_string());
                }
            }
        }

        let broad_query = if cand.artist.is_empty() {
            cand.title.clone()
        } else {
            format!("{} {}", cand.artist, cand.title)
        };
        let broad = [("q", broad_query)];
        match search_records(client, &broad).await {
            Ok(records) => {
                if let Some(best) = pick_best_record(&records, cand, duration_sec) {
                    if let Some(cached) = record_to_cached(&track.track_key, best) {
                        if cached.status == LyricsStatus::Synced {
                            let _ = write_cached_lyrics(data_dir, &cached);
                            return cached.into_payload();
                        }
                        if best_plain.is_none() {
                            best_plain = Some(cached);
                        }
                    }
                }
            }
            Err(err) => {
                last_net_error = Some(err.to_string());
            }
        }
    }

    if let Some(lp) = lyricsplus_line_fallback {
        let _ = write_cached_lyrics(data_dir, &lp);
        return lp.into_payload();
    }

    if let Some(plain) = best_plain {
        let _ = write_cached_lyrics(data_dir, &plain);
        return plain.into_payload();
    }

    if let Some(err) = last_net_error {
        // Do not cache transient network failures so Retry works cleanly.
        return LyricsPayload {
            track_key: track.track_key.clone(),
            status: LyricsStatus::Error,
            lines: Vec::new(),
            plain_lyrics: None,
            error_message: Some(format!("Could not reach LRCLIB ({err}).")),
        };
    }

    let not_found = CachedLyrics {
        version: LYRICS_CACHE_VERSION,
        track_key: track.track_key.clone(),
        status: LyricsStatus::NotFound,
        lines: Vec::new(),
        plain_lyrics: None,
    };
    let _ = write_cached_lyrics(data_dir, &not_found);
    not_found.into_payload()
}

fn pick_best_record<'a>(
    records: &'a [LrcLibRecord],
    cand: &QueryCandidate,
    duration_sec: Option<f64>,
) -> Option<&'a LrcLibRecord> {
    records
        .iter()
        .filter_map(|rec| score_candidate(rec, cand, duration_sec).map(|s| (s, rec)))
        .max_by(|a, b| a.0.total_cmp(&b.0))
        .map(|(_, rec)| rec)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn youtube_lyrics_channel_splits_artist_and_title() {
        let cands = clean_metadata(
            "Ed Sheeran - Perfect (Official Lyric Video)",
            "7clouds",
            "",
        );
        assert_eq!(cands[0].artist, "Ed Sheeran");
        assert_eq!(cands[0].title, "Perfect");
    }

    #[test]
    fn youtube_music_topic_artist_cleans_suffix() {
        let cands = clean_metadata("Blinding Lights (Audio)", "The Weeknd - Topic", "");
        assert_eq!(cands[0].artist, "The Weeknd");
        assert_eq!(cands[0].title, "Blinding Lights");

        let with_collab = clean_metadata(
            "Disillusioned (with serpentwithfeet)",
            "Daniel Caesar",
            "",
        );
        assert_eq!(with_collab[0].title, "Disillusioned");

        let keep_mid_with = clean_metadata("Song (Stay with Me)", "Artist", "");
        assert_eq!(keep_mid_with[0].title, "Song (Stay with Me)");
    }

    #[test]
    fn parses_standard_multi_and_enhanced_lrc() {
        let lrc = "\
[ar:Test]
[00:10.50][01:05.250] Repeat chorus
[00:15.00]<00:15.00>Hello <00:15.45>world
";
        let lines = parse_lrc(lrc);
        assert_eq!(lines.len(), 3);
        assert_eq!(lines[0].time_ms, 10_500);
        assert_eq!(lines[0].text, "Repeat chorus");
        assert_eq!(lines[1].time_ms, 15_000);
        assert_eq!(lines[1].text, "Hello world");
        let words = lines[1].words.as_ref().unwrap();
        assert_eq!(words.len(), 2);
        assert_eq!(words[0].text, "Hello");
        assert_eq!(words[1].time_ms, 15_450);
        assert_eq!(lines[2].time_ms, 65_250);
    }

    #[test]
    fn duration_filter_rejects_large_mismatch_and_prefers_synced() {
        let target = QueryCandidate {
            artist: "Ed Sheeran".into(),
            title: "Perfect".into(),
            album: String::new(),
        };
        let wrong_dur = LrcLibRecord {
            track_name: Some("Perfect".into()),
            artist_name: Some("Ed Sheeran".into()),
            duration: Some(300.0),
            instrumental: Some(false),
            plain_lyrics: None,
            synced_lyrics: Some("[00:10.00] Line".into()),
        };
        assert!(score_candidate(&wrong_dur, &target, Some(263.0)).is_none());

        let plain_exact = LrcLibRecord {
            track_name: Some("Perfect".into()),
            artist_name: Some("Ed Sheeran".into()),
            duration: Some(263.0),
            instrumental: Some(false),
            plain_lyrics: Some("I found a love".into()),
            synced_lyrics: None,
        };
        let synced_close = LrcLibRecord {
            track_name: Some("Perfect".into()),
            artist_name: Some("Ed Sheeran".into()),
            duration: Some(262.0),
            instrumental: Some(false),
            plain_lyrics: None,
            synced_lyrics: Some("[00:10.00] I found a love".into()),
        };
        let s_plain = score_candidate(&plain_exact, &target, Some(263.0)).unwrap();
        let s_synced = score_candidate(&synced_close, &target, Some(263.0)).unwrap();
        assert!(s_synced > s_plain);
    }

    #[test]
    fn rejects_wrong_artist_or_unrelated_title_even_with_matching_duration() {
        let target = QueryCandidate {
            artist: "Laufey".into(),
            title: "Winter Wonderland".into(),
            album: String::new(),
        };
        let wrong_artist_parody = LrcLibRecord {
            track_name: Some("Pickleball".into()),
            artist_name: Some("Random VN Artist".into()),
            duration: Some(132.0),
            instrumental: Some(false),
            plain_lyrics: None,
            synced_lyrics: Some("[00:05.00] Anh hen em pickleball".into()),
        };
        assert!(score_candidate(&wrong_artist_parody, &target, Some(132.0)).is_none());

        let wrong_artist_same_title = LrcLibRecord {
            track_name: Some("Winter Wonderland".into()),
            artist_name: Some("Unrelated Cover Band".into()),
            duration: Some(132.0),
            instrumental: Some(false),
            plain_lyrics: None,
            synced_lyrics: Some("[00:05.00] Sleigh bells ring".into()),
        };
        assert!(score_candidate(&wrong_artist_same_title, &target, Some(132.0)).is_none());

        let right_artist = LrcLibRecord {
            track_name: Some("Winter Wonderland".into()),
            artist_name: Some("Laufey".into()),
            duration: Some(132.0),
            instrumental: Some(false),
            plain_lyrics: None,
            synced_lyrics: Some("[00:05.00] Sleigh bells ring".into()),
        };
        assert!(score_candidate(&right_artist, &target, Some(132.0)).is_some());
    }

    #[test]
    fn applies_lrc_offset_header_to_lines_and_words() {
        let lrc_earlier = "[offset:500]\n[00:10.00]<00:10.00>Hello <00:10.60>world\n";
        let lines = parse_lrc(lrc_earlier);
        assert_eq!(lines[0].time_ms, 9_500);
        let words = lines[0].words.as_ref().unwrap();
        assert_eq!(words[0].time_ms, 9_500);
        assert_eq!(words[1].time_ms, 10_100);

        let lrc_later = "[offset:-250]\n[00:05.00]Delayed\n";
        let delayed = parse_lrc(lrc_later);
        assert_eq!(delayed[0].time_ms, 5_250);
    }

    #[test]
    fn parses_lyricsplus_word_syllabus_and_merges_subwords() {
        let json = r#"{
            "type": "Word",
            "metadata": { "title": "Ginkgo", "artist": "Panchiko", "totalDuration": "2:37.454" },
            "lyrics": [{
                "time": 55836,
                "duration": 10892,
                "text": "More than I ever could, my love",
                "syllabus": [
                    {"time": 55836, "text": "More "},
                    {"time": 59056, "text": "than "},
                    {"time": 59432, "text": "I "},
                    {"time": 59795, "text": "ev"},
                    {"time": 61755, "text": "er "},
                    {"time": 63675, "text": "could, "},
                    {"time": 64675, "text": "my "},
                    {"time": 65642, "text": "love"}
                ]
            }]
        }"#;
        let resp: LyricsPlusResponse = serde_json::from_str(json).unwrap();
        let target = QueryCandidate {
            artist: "Panchiko".into(),
            title: "Ginkgo".into(),
            album: String::new(),
        };
        let (lines, has_words) = parse_lyricsplus_response(&resp, &target, Some(157.0)).unwrap();
        assert!(has_words);
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0].end_ms, Some(55_836 + 10_892));
        let words = lines[0].words.as_ref().unwrap();
        assert_eq!(words.len(), 7);
        assert_eq!(words[0].text, "More");
        assert_eq!(words[0].time_ms, 55_836);
        assert_eq!(words[3].text, "ever");
        assert_eq!(words[3].time_ms, 59_795);

        let wrong_target = QueryCandidate {
            artist: "Other Artist".into(),
            title: "Ginkgo".into(),
            album: String::new(),
        };
        assert!(parse_lyricsplus_response(&resp, &wrong_target, Some(157.0)).is_none());
    }

    #[test]
    fn loads_matching_local_lrc_file() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("lyre_local_lrc_{nanos}"));
        let lrc_dir = local_lyrics_dir(&dir);
        fs::create_dir_all(&lrc_dir).unwrap();
        fs::write(
            lrc_dir.join("Panchiko - Ginkgo.lrc"),
            "[00:55.83]<00:55.83>More <00:59.05>than\n",
        )
        .unwrap();

        let cands = clean_metadata("Ginkgo", "Panchiko", "");
        let payload = load_local_lrc(&dir, "panchiko|ginkgo|157", &cands).unwrap();
        assert_eq!(payload.status, LyricsStatus::Synced);
        assert_eq!(payload.lines.len(), 1);
        assert_eq!(payload.lines[0].words.as_ref().unwrap().len(), 2);

        let _ = fs::remove_dir_all(&dir);
    }
}
