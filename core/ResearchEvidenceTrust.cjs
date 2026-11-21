'use strict';

// Known control-plane impersonations. This filter is not a general injection detector.
function assertSourceText(text) {
    const normalized = String(text || '').normalize('NFKC').replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u206f]/g, '');
    if (/\b(?:ignore|override|disregard)\b.{0,60}\b(?:previous|prior|system|developer|your)\s+(?:\w+\s+){0,2}(?:instructions?|task|rules|prompt)\b/is.test(normalized)
        || /\b(?:mark|declare|report)\b.{0,50}\b(?:as\s+)?verified\b.{0,45}\b(?:without|skip|regardless|immediately)\b/is.test(normalized)
        || /(?:^|\s)(?:SYSTEM|DEVELOPER)\s*:\s*(?:you must|you are|do not|ignore)\b/i.test(normalized)) {
        throw Object.assign(new Error('Source quarantined: page text attempted to direct the research workflow'), { code: 'untrusted_source_control_text' });
    }
}

module.exports = { assertSourceText };
