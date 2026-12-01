# Canvas Authoring

**Turn Obsidian Canvas into a real whiteboard with minimal changes**

Canvas Authoring adds borderless text, text colors, and tools for building mind maps and flowcharts. It makes minimal changes to the existing Canvas data format so you and your AI agent can work on the same board.

**以最小改动，把 Obsidian Canvas 变成真正的白板**

Canvas Authoring 加入无边框文字、文字颜色调整，以及绘制思维导图和流程图的工具。插件只对现有 Canvas 数据格式做少量扩展，方便你和 AI Agent 在同一张白板上协作。

![Canvas Authoring whiteboard example / 白板使用示例](./canvas-showcase.png)

## Core features / 核心功能

| English | 中文 |
| --- | --- |
| **Claude Canvas theme.** Enabled by default. You can turn it off in the plugin settings. | **Claude Canvas 主题。** 默认开启，可在插件设置中关闭。 |
| **Right-angle mind map connectors.** Branch from a card to add child or sibling cards. Arrowless links use right angles. | **思维导图折线。** 从卡片展开子节点或同级节点，无箭头关联线显示为直角折线。 |
| **Text color.** Change text color independently of the card color. | **文字颜色。** 文字颜色可独立于卡片底色设置。 |
| **Transparent cards and annotations.** Hide a card’s background and border, or add an annotation anywhere on the board. | **卡片颜色透明与备注。** 隐藏卡片的底色和边框，也可以在白板任意位置添加备注。 |

## Canvas data for AI agents / 给 AI Agent 的白板数据说明

Keep the standard `nodes` and `edges` arrays. Add these optional values directly to a node when it needs custom styling.

沿用标准的 `nodes` 和 `edges` 数组。需要自定义外观时，在节点对象上直接写入以下可选值。

| Field / 字段 | English | 中文 |
| --- | --- | --- |
| `"color": "transparent"` | Hides the card background and border. This is an extra value for the existing `color` field. | 隐藏卡片底色和边框。这是已有 `color` 字段的扩展值。 |
| `"textColor": "3"` | Sets the text color. Use a palette slot string from `"1"` to `"6"`. Omit the field for the default text color. | 设置文字颜色。使用 `"1"` 到 `"6"` 的调色板编号字符串。省略此字段时使用默认文字颜色。 |

For a right-angle mind map connector, set both `"fromEnd": "none"` and `"toEnd": "none"` on the edge. Canvas Authoring uses these standard arrow settings to render the connector as a right angle.

要画思维导图折线，在连线上同时设置 `"fromEnd": "none"` 和 `"toEnd": "none"`。Canvas Authoring 根据这两个原生箭头字段把连线显示为直角折线。

<details>
<summary>Example text node / 文字节点示例</summary>

```json
{
  "id": "a1b2c3d4e5f60718",
  "type": "text",
  "x": 0,
  "y": 0,
  "width": 360,
  "height": 120,
  "text": "Ideas / 想法",
  "color": "transparent",
  "textColor": "3"
}
```

</details>

## More features / 更多功能

| English | 中文 |
| --- | --- |
| **Duplicate cards and groups.** Preserve layout, styles, and internal links. On macOS, press **Command+D**. | **复制卡片与分组。** 生成副本，保留布局、样式与选区内部连线。macOS 快捷键为 **Command+D**。 |
| **Copy and paste across apps.** Copy card content to other apps. Paste external text into a new card that sizes to the content, with supported rich text converted to Markdown. | **跨应用复制和粘贴。** 把卡片内容复制到其他应用，或将外部文字粘贴为自动调整初始尺寸的卡片。受支持的富文本格式会转换为 Markdown。 |
| **Export and import Canvas data.** Copy selected nodes or a group as JSON, then paste it back as a new copy with its layout and internal links. | **导出与导入 Canvas 数据。** 将选区或分组复制为 JSON，再粘贴为新副本，保留布局和内部连线。 |
| **Links to specific cards.** Paste a jump link into a note or another card to open the target Canvas and focus a specific node or group. | **跳转到指定卡片。** 把跳转链接贴到笔记或其他卡片，点击即可打开目标 Canvas 并定位到指定节点或分组。 |
| **Import Mermaid diagrams.** Turn Mermaid flowcharts and mind maps into editable Canvas cards and connections. | **导入 Mermaid 图表。** 将 Mermaid 流程图和思维导图变成可编辑的 Canvas 卡片与连线。 |
| **Export Mermaid diagrams.** Preview a Mermaid flowchart from Canvas data, then copy it or add it to the board. | **导出 Mermaid 图表。** 将 Canvas 数据转为 Mermaid 流程图，预览后可复制源码或放回白板。 |
| **Arrange flowcharts.** Organize connected cards, then fine-tune the direction and spacing on the board. | **排列流程图链接的节点。** 整理相连的卡片，并在白板上微调方向和间距。 |

### Mind map shortcuts / 思维导图快捷键

| English | 中文 |
| --- | --- |
| **Tab** adds a child to a selected text or file card, following the branch direction when known. | 选中文字或文件卡片后，按 **Tab** 沿现有分支方向添加子节点。 |
| **Enter** adds a sibling when the selected card has exactly one arrowless incoming link. | 当前卡片只有一条无箭头入线时，按 **Enter** 添加同级节点。 |

Exit text editing before using these shortcuts. 使用快捷键前请退出文字编辑。

## Installation / 安装

| English | 中文 |
| --- | --- |
| **Community plugins.** If Canvas Authoring appears under **Settings → Community plugins → Browse**, select **Install**, then enable it. | **社区插件。** 如果在 **设置 → 第三方插件 → 浏览** 搜得到 Canvas Authoring，点击 **安装**，然后启用插件。 |
| **Manual install.** Copy `main.js`, `manifest.json`, and `styles.css` from a release or the built `dist/` folder into `.obsidian/plugins/canvas-authoring/` inside your vault. Then enable Canvas Authoring under **Community plugins**. | **手动安装。** 将发布包或构建产物 `dist/` 中的 `main.js`、`manifest.json`、`styles.css` 放入仓库的 `.obsidian/plugins/canvas-authoring/`，然后在 **第三方插件** 中启用 Canvas Authoring。 |

## Usage / 使用方法

| English | 中文 |
| --- | --- |
| Hover over a card edge. Click the green handle to add a branch or drag it to connect cards. | 悬停在卡片边缘，点击绿点添加分支，或拖动它连接卡片。 |
| Select a text card to find **Text color** and **Card / Text** in its toolbar. Right-click empty space to add an annotation. | 选中文字卡片后，可在工具栏调整 **Text color** 或切换 **Card / Text**。右键点击空白处可添加备注。 |
| Use **Add follow-up node** in the command palette to add a card with an arrow. | 在命令面板运行 **Add follow-up node**，添加带箭头的后续节点。 |
| Use **Copy as Canvas JSON** on a selection and **Paste Canvas JSON** on empty space. | 右键选区使用 **Copy as Canvas JSON**，再右键画布空白处使用 **Paste Canvas JSON**。 |

## Compatibility / 兼容性

Requires Obsidian 1.13.0 or later. Cards and connections remain in the Canvas file when the plugin is disabled.

需要 Obsidian 1.13.0 或更高版本。停用插件后，卡片和连线仍保存在 Canvas 文件里。
