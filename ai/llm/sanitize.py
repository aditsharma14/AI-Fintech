from typing import Any

"""Untrusted text goes into prompts inside tags such as <fact> and <chunk>; it must not be able to close them and pose as instructions."""


def defang(text: Any) -> Any:
    """Replace angle brackets with look-alike single quotation marks so data can never form or close a prompt tag."""
    return str(text).replace("<", "‹").replace(">", "›")
