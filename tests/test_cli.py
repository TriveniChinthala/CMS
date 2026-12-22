import json

from agent_studio.cli import main


def test_list_tools_includes_section_extraction(capsys):
    main(["list-tools"])
    tools = json.loads(capsys.readouterr().out)
    section_tool = next(tool for tool in tools if tool["name"] == "section.extract")
    assert section_tool["version"] == "1.0.0"
