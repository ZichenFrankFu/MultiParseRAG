import re

from .models import IntentRequest, IntentRuleCheck, IntentTrace, UserIntent

_SMALL_TALK = {
    "hello",
    "hello there",
    "hey",
    "hi",
    "hi there",
    "good morning",
    "good afternoon",
    "good evening",
    "thank you",
    "thanks",
    "thanks a lot",
    "bye",
    "goodbye",
    "你好",
    "您好",
    "嗨",
    "哈喽",
    "早上好",
    "下午好",
    "晚上好",
    "谢谢",
    "谢谢你",
    "多谢",
    "再见",
}
_PUNCTUATION = " \t\r\n,.!?;:~，。！？；：～、"
_POLITE_PREFIX = re.compile(
    r"^(?:(?:请问?|麻烦(?:你)?|帮我)[\s，,、]*|(?:please|can you|could you)\b[\s,]+)+",
    re.I,
)
_SUMMARY_PREFIX = re.compile(
    r"^(?:(?:总结|概括|概述|归纳|简述)(?:一下)?|summari[sz]e\b|"
    r"(?:give me )?(?:an overview|a summary) of\b)",
    re.I,
)
_COMPARE_PREFIX = re.compile(
    r"^(?:对比(?:一下)?|比较(?:一下|(?=\s|[:：]|.+[与和跟及、].+))|compare\b)", re.I
)
_COMPARE_CUE = re.compile(
    r"有(?:什么|何)(?:主要)?(?:区别|差别|不同)|(?:差异|区别)(?:是什么|在哪)|哪个更|"
    r"\b(?:differences? between|versus)\b|\bvs\b",
    re.I,
)
_PROCEDURE_CUE = re.compile(
    r"^(?:如何|怎么|怎样)|(?:步骤|流程)(?:是什么|有哪些)|"
    r"^how (?:to|do (?:i|we)|can (?:i|we)|should (?:i|we))\b|\bsteps (?:to|for)\b",
    re.I,
)


def analyze_intent(request: IntentRequest) -> IntentTrace:
    query = request.query
    polite_prefix = _POLITE_PREFIX.match(query)
    directive = query[polite_prefix.end() :] if polite_prefix else query
    summarize = _SUMMARY_PREFIX.match(directive)
    compare = _COMPARE_PREFIX.match(directive)
    intent = request.intent
    checks: list[IntentRuleCheck] = []

    def check(candidate: UserIntent, match: re.Match[str] | str | None) -> bool:
        matched_text = match.group() if isinstance(match, re.Match) else match
        checks.append(IntentRuleCheck(intent=candidate, match=matched_text))
        return matched_text is not None

    if intent == "auto":
        greeting = " ".join(query.casefold().split()).strip(_PUNCTUATION)
        if check("small_talk", greeting if greeting in _SMALL_TALK else None):
            intent = "small_talk"
        elif check("summarize", summarize):
            intent = "summarize"
        elif check("compare", compare or _COMPARE_CUE.search(directive)):
            intent = "compare"
        elif check("how_to", _PROCEDURE_CUE.search(directive)):
            intent = "how_to"
        else:
            intent = "lookup"

    retrieval_query = query
    action = "keep"
    removed_instruction = None
    prefix = {"summarize": summarize, "compare": compare}.get(intent)
    if intent == "small_talk":
        retrieval_query = None
        action = "skip"
    elif prefix:
        subject = directive[prefix.end() :].lstrip(" \t\r\n:：,，、")
        if subject.strip(_PUNCTUATION):
            retrieval_query = subject
            action = "rewrite"
            removed_instruction = directive[: len(directive) - len(subject)]

    return IntentTrace(
        query=query,
        intent=intent,
        retrieval_query=retrieval_query,
        mode="auto" if request.intent == "auto" else "manual",
        normalized_query=directive,
        removed_prefix=polite_prefix.group() if polite_prefix else None,
        rule_checks=checks,
        retrieval_action=action,
        removed_instruction=removed_instruction,
    )


def resolve_intent(request: IntentRequest) -> tuple[UserIntent, str | None]:
    result = analyze_intent(request)
    return result.intent, result.retrieval_query
