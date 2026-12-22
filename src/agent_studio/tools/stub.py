from agent_studio.contracts.base import ContractModel
from agent_studio.tools.base import Tool, ToolContext


class TextPayload(ContractModel):
    text: str


class WordCount(ContractModel):
    word_count: int


class CleanText(Tool):
    name = "stub.clean_text"
    version = "1.0.0"
    description = "Collapse whitespace in local smoke-test text"
    input_schema = TextPayload
    output_schema = TextPayload

    async def execute(self, inputs: TextPayload, context: ToolContext) -> TextPayload:
        return TextPayload(text=" ".join(inputs.text.split()))


class CountWords(Tool):
    name = "stub.count_words"
    version = "1.0.0"
    description = "Count words in local smoke-test text"
    input_schema = TextPayload
    output_schema = WordCount

    async def execute(self, inputs: TextPayload, context: ToolContext) -> WordCount:
        return WordCount(word_count=len(inputs.text.split()))
