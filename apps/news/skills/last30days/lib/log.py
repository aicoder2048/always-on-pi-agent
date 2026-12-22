"""News supplies its own sanitized source audit; do not log query or upstream errors."""


def source_log(*args, **kwargs):
    pass
