/*
 * Khối lập trình dùng chung cho mọi mạch (không phụ thuộc phần cứng):
 *   Logic · Điều khiển (vòng lặp, chờ đến khi) · Thời gian · Toán · Chữ · Biến · Danh sách
 *
 * Mã C++ sinh ra chỉ dùng một tập con đơn giản (while / for / break / ?: / gọi hàm ct_*) để
 * pythonGenerator.js dịch tiếp sang MicroPython. Hàm ct_* có bản C++ (PROGRAM_CPP_HELPERS)
 * và bản Python (PROGRAM_PY_HELPERS) cùng tên, cùng ý nghĩa.
 */
import * as Blockly from "blockly";
import "blockly/blocks";
import * as VietnameseMessages from "blockly/msg/vi";
import { javascriptGenerator } from "blockly/javascript";
import { ANY_VALUE, applyShadowDefaults, inlineValueInputs, numberShadowXml } from "./valueSlots.js";
import { unmarkedCode } from "./codeSourceMap.js";
import { LIST_TYPE } from "./programRuntime.js";

export { LIST_TYPE };


// Dùng bộ thông điệp Blockly tiếng Việt cho toàn bộ menu chuột phải, khối chuẩn,
// hộp thoại và các thao tác trên vùng lập trình. Các mục hiển thị chưa tự nhiên
// được hiệu chỉnh thêm bên dưới để thống nhất thuật ngữ của CT Robot EDU.
Blockly.setLocale(VietnameseMessages);

Object.assign(Blockly.Msg, {
  ADD_COMMENT: "Thêm nhận xét",
  REMOVE_COMMENT: "Xóa nhận xét",
  DUPLICATE_BLOCK: "Sao chép khối",
  DELETE_BLOCK: "Xóa khối",
  DELETE_X_BLOCKS: "Xóa %1 khối",
  DELETE_ALL_BLOCKS: "Xóa tất cả khối",
  CLEAN_UP: "Sắp xếp lại các khối",
  COLLAPSE_BLOCK: "Thu gọn khối",
  COLLAPSE_ALL: "Thu gọn tất cả khối",
  EXPAND_BLOCK: "Mở rộng khối",
  EXPAND_ALL: "Mở rộng tất cả khối",
  DISABLE_BLOCK: "Vô hiệu hóa khối",
  ENABLE_BLOCK: "Kích hoạt khối",
  EXTERNAL_INPUTS: "Đầu vào bên ngoài",
  INLINE_INPUTS: "Đầu vào cùng dòng",
  HELP: "Trợ giúp",
  UNDO: "Hoàn tác",
  REDO: "Làm lại",
  PROCEDURES_DEFNORETURN_TITLE: "TẠO KHỐI",
  PROCEDURES_DEFNORETURN_PROCEDURE: "khối mới",
  PROCEDURES_DEFNORETURN_DO: "thực hiện",
  PROCEDURES_DEFNORETURN_COMMENT: "Mô tả khối tự tạo này...",
  PROCEDURES_DEFNORETURN_TOOLTIP: "Tạo một khối lệnh riêng bằng cách ghép các khối có sẵn. Có thể thêm tham số trong biểu tượng cài đặt.",
  PROCEDURES_CALLNORETURN_TOOLTIP: "Gọi và thực hiện khối lệnh do bạn tự tạo: %1.",
  PROCEDURES_CALL_DISABLED_DEF_WARNING: "Không thể gọi khối tự tạo '%1' vì khối định nghĩa đang bị vô hiệu hóa.",
  PROCEDURES_BEFORE_PARAMS: "với:",
  PROCEDURES_CALL_BEFORE_PARAMS: "với:",
  PROCEDURES_MUTATORCONTAINER_TITLE: "tham số",
  PROCEDURES_MUTATORCONTAINER_TOOLTIP: "Thêm, xóa hoặc sắp xếp các tham số cho khối tự tạo.",
  PROCEDURES_MUTATORARG_TITLE: "tên tham số:",
  PROCEDURES_MUTATORARG_TOOLTIP: "Thêm một tham số để khối tự tạo nhận giá trị khi được gọi.",
  PROCEDURES_DEF_DUPLICATE_WARNING: "Tên tham số bị trùng. Hãy đặt mỗi tham số một tên khác nhau.",
  PROCEDURES_HIGHLIGHT_DEF: "Làm nổi bật phần định nghĩa khối",
  PROCEDURES_CREATE_DO: "Tạo khối gọi",
});

const COLOUR = {
  logic: "#6b7280",
  control: "#dd6b20",
  time: "#805ad5",
  math: "#8b5e3c",
  text: "#3b82f6",
  variable: "#d6336c",
  list: "#0d9488",
};

/** Tên định danh hàm ngắn, ổn định; tên trùng sau chuẩn hóa cũng được xem là trùng. */
export function customProcedureCodeName(name) {
  const base = String(name || "khoi_moi").normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d").replace(/Đ/g, "D")
    .replace(/[^A-Za-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase() || "khoi_moi";
  return `f_${base.slice(0, 14)}`;
}

function findDuplicateProcedure(workspace, name, currentBlock = null) {
  const codeName = customProcedureCodeName(name);
  return (workspace?.getBlocksByType?.("procedures_defnoreturn", false) || []).find(block =>
    block !== currentBlock && customProcedureCodeName(block.getFieldValue("NAME")) === codeName
  ) || null;
}

/** Mô hình tham số giả lập: có name/getId cho Blockly serializer nhưng KHÔNG đăng ký vào VariableMap. */
function makeProcedureParameterModel(name, id) {
  const stableId = String(id || `ct_param_${String(name || "arg")}`);
  return { name: String(name || "X"), getId: () => stableId };
}

function setProcedureDefinitionParameters(block, names, ids = []) {
  block.arguments_ = [...names];
  block.paramIds_ = block.arguments_.map((_, index) => String(ids[index] || `${block.id}_param_${index}`));
  block.argumentVarModels_ = block.arguments_.map((name, index) =>
    makeProcedureParameterModel(name, block.paramIds_[index])
  );
}

function procedureMutationArgs(mutation) {
  const names = [];
  const ids = [];
  for (const child of Array.from(mutation?.childNodes || [])) {
    if (child.nodeName?.toLowerCase() !== "arg") continue;
    names.push(child.getAttribute("name") || `X${names.length + 1}`);
    ids.push(child.getAttribute("paramId") || "");
  }
  return { names, ids };
}

// Gắn kiểm tra tên vào cả khối mới lẫn khối được nạp từ dự án đã lưu.
const procedureDefinitionBlock = Blockly.Blocks.procedures_defnoreturn;
if (procedureDefinitionBlock?.init && !procedureDefinitionBlock.__ctNameValidationInstalled) {
  const originalInit = procedureDefinitionBlock.init;
  procedureDefinitionBlock.init = function (...args) {
    originalInit.apply(this, args);
    // Cho các khối tham số trên chữ ký nằm cùng hàng với tên khối.
    this.setInputsInline?.(true);
    const nameField = this.getField?.("NAME");
    if (nameField?.setValidator) {
      nameField.setValidator(function (candidate) {
        const duplicate = findDuplicateProcedure(this.getSourceBlock()?.workspace, candidate, this.getSourceBlock());
        if (duplicate) {
          this.getSourceBlock()?.setWarningText?.(`Không thể tạo khối: tên hàm đã được sử dụng bởi khối “${duplicate.getFieldValue("NAME")}”. Hãy chọn tên khác.`);
          return null;
        }
        this.getSourceBlock()?.setWarningText?.(null);
        return candidate;
      });
    }
  };
  procedureDefinitionBlock.__ctNameValidationInstalled = true;
}

// Quan trọng: Blockly mặc định tạo VariableModel toàn cục cho từng tham số thủ tục.
// Ghi đè các điểm tạo/lưu tham số để dùng mô hình cục bộ, không gọi createVariable/getVariable.
if (procedureDefinitionBlock && !procedureDefinitionBlock.__ctScopedArgumentsInstalled) {
  procedureDefinitionBlock.domToMutation = function (mutation) {
    const { names, ids } = procedureMutationArgs(mutation);
    setProcedureDefinitionParameters(this, names, ids);
    this.updateParams_?.();
    Blockly.Procedures.mutateCallers(this);
    this.setStatements_?.(mutation.getAttribute("statements") !== "false");
  };

  procedureDefinitionBlock.loadExtraState = function (state) {
    const params = Array.isArray(state?.params) ? state.params : [];
    setProcedureDefinitionParameters(
      this,
      params.map((param, index) => param?.name || `X${index + 1}`),
      params.map(param => param?.id || "")
    );
    this.updateParams_?.();
    Blockly.Procedures.mutateCallers(this);
    this.setStatements_?.(state?.hasStatements === false ? false : true);
  };

  // Blockly.Xml.variablesToDom() thu thập getVarModels() của mọi block.
  // Tham số không phải biến trong VariableMap, nên không được xuất vào <variables>.
  procedureDefinitionBlock.getVarModels = function () { return []; };

  // Menu chuột phải mặc định của Blockly còn có mục "tạo biến lấy giá trị" cho
  // từng tham số. Bỏ các mục đó vì tham số nay là p0/p1 cục bộ, không phải biến.
  if (procedureDefinitionBlock.customContextMenu && !procedureDefinitionBlock.__ctScopedParameterMenuInstalled) {
    const originalContextMenu = procedureDefinitionBlock.customContextMenu;
    procedureDefinitionBlock.customContextMenu = function (options) {
      originalContextMenu.call(this, options);
      const parameterMenuLabels = new Set((this.argumentVarModels_ || []).map(model =>
        Blockly.Msg.VARIABLES_SET_CREATE_GET?.replace("%1", model.name)
      ));
      for (let index = options.length - 1; index >= 0; index -= 1) {
        if (parameterMenuLabels.has(options[index]?.text)) options.splice(index, 1);
      }
    };
    procedureDefinitionBlock.__ctScopedParameterMenuInstalled = true;
  }

  procedureDefinitionBlock.compose = function (containerBlock) {
    const names = [];
    const ids = [];
    let paramBlock = containerBlock.getInputTargetBlock("STACK");
    while (paramBlock && !paramBlock.isInsertionMarker?.()) {
      names.push(String(paramBlock.getFieldValue("NAME") || "X"));
      ids.push(paramBlock.id);
      paramBlock = paramBlock.nextConnection?.targetBlock() || null;
    }
    setProcedureDefinitionParameters(this, names, ids);
    this.updateParams_?.();
    Blockly.Procedures.mutateCallers(this);

    const statements = containerBlock.getFieldValue("STATEMENTS");
    if (statements !== null) {
      const hasStatements = statements === "TRUE";
      if (hasStatements !== this.hasStatements_) {
        if (hasStatements) {
          this.setStatements_(true);
          this.statementConnection_?.reconnect(this, "STACK");
          this.statementConnection_ = null;
        } else {
          const stackConnection = this.getInput("STACK")?.connection;
          this.statementConnection_ = stackConnection?.targetConnection || null;
          if (this.statementConnection_) {
            const stackBlock = stackConnection.targetBlock();
            stackBlock?.unplug();
            stackBlock?.bumpNeighbours();
          }
          this.setStatements_(false);
        }
      }
    }
  };

  procedureDefinitionBlock.__ctScopedArgumentsInstalled = true;
}

// Khối tham số trong mutator chỉ là nhãn văn bản. Không tạo/xóa biến toàn cục khi sửa tên.
const procedureMutatorArgumentBlock = Blockly.Blocks.procedures_mutatorarg;
if (procedureMutatorArgumentBlock && !procedureMutatorArgumentBlock.__ctNoGlobalVariableArguments) {
  procedureMutatorArgumentBlock.validator_ = function (candidate) {
    const sourceBlock = this.getSourceBlock?.();
    const clean = String(candidate ?? "").replace(/[\s\xa0]+/g, " ").trim();
    if (!clean) return null;
    const workspace = sourceBlock?.workspace;
    const duplicate = workspace?.getAllBlocks?.(false)?.some(block =>
      block !== sourceBlock && String(block.getFieldValue?.("NAME") || "").toLowerCase() === clean.toLowerCase()
    );
    return duplicate ? null : clean;
  };
  procedureMutatorArgumentBlock.deleteIntermediateVars_ = function () {};
  procedureMutatorArgumentBlock.__ctNoGlobalVariableArguments = true;
}

// Khối gọi thủ tục cũng không được tạo VariableModel cho từng cổng tham số.
for (const type of ["procedures_callnoreturn", "procedures_callreturn"]) {
  const callBlock = Blockly.Blocks[type];
  if (!callBlock || callBlock.__ctScopedArgumentsInstalled) continue;
  // Ngăn serializer và menu biến coi tham số lời gọi là biến toàn cục.
  callBlock.getVarModels = function () { return []; };
  callBlock.setProcedureParameters_ = function (parameterNames, parameterIds) {
    const names = [...(parameterNames || [])];
    const ids = Array.isArray(parameterIds) ? [...parameterIds] : names.map((_, index) => `${this.id}_arg_${index}`);
    if (ids.length !== names.length) throw new RangeError("Số ID tham số không khớp số lượng tham số.");

    const definition = Blockly.Procedures.getDefinition(this.getProcedureCall(), this.workspace);
    const mutatorIcon = definition?.getIcon?.(Blockly.icons?.MutatorIcon?.TYPE || "mutator");
    const mutatorOpen = Boolean(mutatorIcon?.bubbleIsVisible?.());
    if (!mutatorOpen) {
      this.quarkConnections_ = {};
      this.quarkIds_ = null;
    } else {
      this.setCollapsed?.(false);
    }

    if (names.join("\n") === (this.arguments_ || []).join("\n")) {
      this.quarkIds_ = ids;
      return;
    }

    if (!this.quarkIds_) {
      this.quarkConnections_ = {};
      this.quarkIds_ = [];
    }
    for (let index = 0; index < (this.arguments_ || []).length; index += 1) {
      const input = this.getInput(`ARG${index}`);
      const connection = input?.connection?.targetConnection;
      if (!connection) continue;
      const oldId = this.quarkIds_?.[index];
      if (oldId) this.quarkConnections_[oldId] = connection;
      if (mutatorOpen && oldId && !ids.includes(oldId)) {
        connection.disconnect();
        connection.getSourceBlock()?.bumpNeighbours();
      }
    }

    this.arguments_ = names;
    // Đây là metadata nội bộ, tuyệt đối không nằm trong workspace VariableMap.
    this.argumentVarModels_ = names.map((name, index) => makeProcedureParameterModel(name, `${this.id}_arg_${index}`));
    this.updateShape_?.();
    this.quarkIds_ = ids;

    for (let index = 0; index < names.length; index += 1) {
      const paramId = ids[index];
      const connection = paramId ? this.quarkConnections_?.[paramId] : null;
      if (connection && !connection.reconnect(this, `ARG${index}`)) delete this.quarkConnections_[paramId];
    }
  };
  callBlock.__ctScopedArgumentsInstalled = true;
}

// Đặt khối tham số THƯỜNG (không phải shadow) ngay trong chữ ký định nghĩa.
// Shadow block của Blockly không thể kéo trực tiếp ra ngoài, vì vậy dùng block
// thường và tự tạo lại một block mới vào chữ ký sau khi người dùng kéo block đi.
function updateProcedureParameterBlock(parameterBlock, definitionBlock, index, name) {
  parameterBlock.parameterIndex_ = index;
  parameterBlock.parameterName_ = name || `arg${index}`;
  parameterBlock.procedureName_ = definitionBlock.getFieldValue("NAME") || "";
  parameterBlock.procedureId_ = definitionBlock.id;
  parameterBlock.getField?.("LABEL")?.setValue(parameterBlock.parameterName_);
  parameterBlock.setTooltip?.(`Tham số \"${parameterBlock.parameterName_}\" của khối \"${parameterBlock.procedureName_}\". Kéo vào phần thân của chính khối này.`);
}

function createInlineProcedureParameter(definitionBlock, inputName, index, name) {
  const workspace = definitionBlock.workspace;
  const input = definitionBlock.getInput(inputName);
  if (!workspace || !input?.connection) return null;
  const existing = input.connection.targetBlock();
  if (existing && !existing.isShadow?.()) return existing;

  const eventsWereEnabled = Blockly.Events.isEnabled();
  if (eventsWereEnabled) Blockly.Events.disable();
  let parameterBlock;
  try {
    if (existing?.isShadow?.()) existing.dispose(false);
    parameterBlock = workspace.newBlock("ct_procedure_parameter");
    updateProcedureParameterBlock(parameterBlock, definitionBlock, index, name);
    parameterBlock.initSvg?.();
    input.connection.connect(parameterBlock.outputConnection);
    parameterBlock.render?.();
    definitionBlock.render?.();
  } finally {
    if (eventsWereEnabled) Blockly.Events.enable();
  }
  return parameterBlock;
}

if (procedureDefinitionBlock?.updateParams_ && !procedureDefinitionBlock.__ctInlineParameterBlocksInstalled) {
  const originalUpdateParams = procedureDefinitionBlock.updateParams_;
  procedureDefinitionBlock.updateParams_ = function (...args) {
    originalUpdateParams.apply(this, args);

    const parameterNames = this.arguments_ || [];
    const label = parameterNames.length ? "với" : "";
    this.setFieldValue?.(label, "PARAMS");
    this.__ctParameterInputNames = this.__ctParameterInputNames || [];

    for (let index = 0; index < parameterNames.length; index += 1) {
      const inputName = `CT_PARAM_${index}`;
      let input = this.getInput?.(inputName);
      if (!input) {
        input = this.appendValueInput(inputName);
        input.setCheck?.(null);
        if (this.getInput?.("STACK")) this.moveInputBefore(inputName, "STACK");
      }

        const currentBlock = input.connection?.targetBlock?.();
      if (currentBlock?.type === "ct_procedure_parameter" && !currentBlock.isShadow?.()) {
        updateProcedureParameterBlock(currentBlock, this, index, parameterNames[index]);
      }
      // Không tạo block ngay tại đây: khi mở XML, Blockly vẫn còn đang nạp các
      // <value> con của định nghĩa. Tạo ở microtask sau để không đè lên block đã lưu.
      Promise.resolve().then(() => {
        if (!this.workspace || !this.getInput?.(inputName)) return;
        const latest = this.getInput(inputName).connection?.targetBlock?.();
        if (latest?.type === "ct_procedure_parameter" && !latest.isShadow?.()) {
          updateProcedureParameterBlock(latest, this, index, parameterNames[index]);
          return;
        }
        createInlineProcedureParameter(this, inputName, index, parameterNames[index]);
      });
      this.__ctParameterInputNames[index] = inputName;
    }

    for (let index = parameterNames.length; index < this.__ctParameterInputNames.length; index += 1) {
      const inputName = this.__ctParameterInputNames[index];
      if (inputName && this.getInput?.(inputName)) this.removeInput(inputName, true);
    }
    this.__ctParameterInputNames.length = parameterNames.length;
  };
  procedureDefinitionBlock.__ctInlineParameterBlocksInstalled = true;
}

// Lắng nghe BLOCK_MOVE ở cấp workspace (không dùng onchange riêng trên định nghĩa,
// vì Blockly không gửi mọi sự kiện di chuyển của block con tới block cha).
function installProcedureParameterRestoreListener(workspace) {
  if (!workspace || workspace.__ctProcedureParameterRestoreListener) return;
  const listener = event => {
    if (event?.type !== Blockly.Events.BLOCK_MOVE || !event.oldParentId) return;
    const definition = workspace.getBlockById?.(event.oldParentId);
    if (!definition || definition.type !== "procedures_defnoreturn") return;
    const match = /^CT_PARAM_(\d+)$/.exec(event.oldInputName || "");
    if (!match) return;
    const index = Number(match[1]);
    const parameterNames = definition.arguments_ || [];
    if (index >= parameterNames.length) return;
    const inputName = event.oldInputName;
    const input = definition.getInput?.(inputName);
    if (!input?.connection || input.connection.targetBlock()) return;
    createInlineProcedureParameter(definition, inputName, index, parameterNames[index]);
  };
  workspace.addChangeListener(listener);
  workspace.__ctProcedureParameterRestoreListener = listener;
}

if (procedureDefinitionBlock?.init && !procedureDefinitionBlock.__ctParameterRefillInstalled) {
  const originalInit = procedureDefinitionBlock.init;
  procedureDefinitionBlock.init = function (...args) {
    originalInit.apply(this, args);
    installProcedureParameterRestoreListener(this.workspace);
  };
  procedureDefinitionBlock.__ctParameterRefillInstalled = true;
}



/* =====================================================
   Nhãn tiếng Việt cho khối biến chuẩn của Blockly
===================================================== */
Object.assign(Blockly.Msg, {
  VARIABLES_SET: "ĐẶT %1 = %2",
  MATH_CHANGE_TITLE: "TĂNG %1 THÊM %2",
  VARIABLES_DEFAULT_NAME: "biến",
  NEW_VARIABLE: "Tạo biến...",
  NEW_VARIABLE_TITLE: "Tên biến mới:",
  NEW_VARIABLE_TYPE_TITLE: "Kiểu biến mới:",
  RENAME_VARIABLE: "Đổi tên biến...",
  RENAME_VARIABLE_TITLE: "Đổi tên tất cả biến \"%1\" thành:",
  DELETE_VARIABLE: "Xóa biến \"%1\"",
  DELETE_VARIABLE_CONFIRMATION: "Xóa %1 chỗ đang dùng biến \"%2\"?",
  VARIABLE_ALREADY_EXISTS: "Đã có biến tên \"%1\".",
  VARIABLE_ALREADY_EXISTS_FOR_ANOTHER_TYPE: "Tên \"%1\" đã được dùng cho một loại khác.",
  VARIABLES_SET_TOOLTIP: "Gán giá trị cho biến.",
  VARIABLES_GET_TOOLTIP: "Giá trị hiện tại của biến.",
  MATH_CHANGE_TOOLTIP: "Cộng thêm một số vào biến (số âm để giảm).",
  PROCEDURE_ALREADY_EXISTS: "Đã có tên \"%1\".",
});

/* =====================================================
   Helper
===================================================== */

const code = (block, name, fallback = "0") =>
  javascriptGenerator.valueToCode(block, name, javascriptGenerator.ORDER_NONE) || fallback;

const textCode = (block, name) => `ct_str(${code(block, name, 'String("")')})`;

function literalNumber(text) {
  const t = unmarkedCode(text).trim();
  return /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : null;
}

function define(type, json, generator) {
  Blockly.Blocks[type] = {
    init() {
      this.jsonInit(json);
      applyShadowDefaults(this, json, Blockly.utils.xml.textToDom);
      inlineValueInputs(this);
    },
  };
  javascriptGenerator.forBlock[type] = generator;
}

const num = (name, shadow) => ({ type: "input_value", name, check: ANY_VALUE, shadow });
const txt = (name, shadowText) => ({ type: "input_value", name, check: ANY_VALUE, shadowText });
const cond = name => ({ type: "input_value", name, check: "Boolean" });

const reporter = (type, message0, args0, output, colour, tooltip, generator) =>
  define(type, { message0, args0, output, colour, tooltip, inputsInline: true }, (block) => [generator(block), javascriptGenerator.ORDER_ATOMIC]);

const statement = (type, message0, args0, colour, tooltip, generator) =>
  define(type, { message0, args0, previousStatement: null, nextStatement: null, colour, tooltip, inputsInline: true }, generator);

/* =====================================================
   LOGIC (thêm): ?: và "nằm trong khoảng"
===================================================== */

reporter("ct_ternary", "NẾU %1 THÌ %2 NẾU KHÔNG %3",
  [cond("COND"), num("A", 1), num("B", 0)], null, COLOUR.logic,
  "Giá trị thay đổi theo điều kiện: đúng thì lấy ô THÌ, sai thì lấy ô NẾU KHÔNG.",
  b => `(${code(b, "COND", "false")} ? ${code(b, "A", "1")} : ${code(b, "B", "0")})`);

reporter("ct_between", "%1 NẰM TRONG KHOẢNG %2 – %3",
  [num("X", 0), num("A", 0), num("B", 10)], "Boolean", COLOUR.logic,
  "Đúng khi giá trị nằm từ ô đầu đến ô sau (tính cả hai đầu).",
  b => `ct_between(${code(b, "X")}, ${code(b, "A")}, ${code(b, "B", "10")})`);

/* =====================================================
   ĐIỀU KHIỂN: vòng lặp, chờ đến khi, thoát/bỏ qua
===================================================== */

function loopBlock(type, header, tooltip, build) {
  define(type, {
    message0: header.message, args0: header.args,
    message1: "%1", args1: [{ type: "input_statement", name: "DO" }],
    previousStatement: null, nextStatement: null, colour: COLOUR.control, tooltip, inputsInline: true,
  }, block => build(block, javascriptGenerator.statementToCode(block, "DO")));
}

loopBlock("ct_while", { message: "LẶP TRONG KHI %1", args: [cond("COND")] },
  "Lặp lại các khối bên trong chừng nào điều kiện còn đúng.",
  (b, body) => `while (${code(b, "COND", "false")}) {\n${body}}\n`);

loopBlock("ct_repeat_until", { message: "LẶP CHO ĐẾN KHI %1", args: [cond("COND")] },
  "Lặp lại các khối bên trong cho đến khi điều kiện đúng.",
  (b, body) => `while (!(${code(b, "COND", "true")})) {\n${body}}\n`);

loopBlock("ct_for", {
  message: "ĐẾM %1 TỪ %2 ĐẾN %3 BƯỚC %4",
  args: [{ type: "field_variable", name: "VAR", variable: "i" }, num("FROM", 1), num("TO", 10), num("BY", 1)],
}, "Cho biến chạy từ số đầu đến số cuối, mỗi vòng thêm một bước (bước âm để đếm ngược).",
(b, body) => {
  const v = varName(b.workspace, b.getFieldValue("VAR"));
  const from = code(b, "FROM", "1");
  const to = code(b, "TO", "10");
  const by = code(b, "BY", "1");
  const step = literalNumber(by);
  const down = step !== null && step < 0;
  const update = down ? `${v} -= ${Math.abs(step)}` : `${v} += ${by}`;
  return `for (${v} = ${from}; ${v} ${down ? ">=" : "<="} ${to}; ${update}) {\n${body}}\n`;
});

statement("ct_wait_until", "CHỜ ĐẾN KHI %1", [cond("COND")], COLOUR.control,
  "Dừng tại đây cho đến khi điều kiện đúng.",
  b => `while (!(${code(b, "COND", "true")})) {\n  delay(1);\n}\n`);

const LOOP_TYPES = new Set(["ct_repeat", "ct_while", "ct_repeat_until", "ct_for", "ct_forever"]);

function loopOnlyBlock(type, message, tooltip, word) {
  Blockly.Blocks[type] = {
    init() {
      this.jsonInit({ message0: message, previousStatement: null, colour: COLOUR.control, tooltip });
      this.setOnChange(() => {
        if (!this.workspace || this.isInFlyout) return;
        let parent = this.getSurroundParent();
        while (parent && !LOOP_TYPES.has(parent.type)) parent = parent.getSurroundParent();
        this.setWarningText(parent ? null : "Khối này chỉ dùng được bên trong một vòng lặp.");
      });
    },
  };
  javascriptGenerator.forBlock[type] = () => `${word};\n`;
}
loopOnlyBlock("ct_break", "THOÁT VÒNG LẶP", "Dừng vòng lặp hiện tại và chạy tiếp khối phía sau vòng lặp.", "break");
loopOnlyBlock("ct_continue", "BỎ QUA LẦN LẶP NÀY", "Bỏ phần còn lại của lần lặp này và sang lần lặp kế tiếp.", "continue");

/* =====================================================
   THỜI GIAN (thêm)
===================================================== */

statement("ct_wait_ms", "CHỜ %1 MILI-GIÂY", [num("MS", 500)], COLOUR.time,
  "Dừng chương trình một khoảng thời gian tính bằng mili-giây.",
  b => `delay(${code(b, "MS", "500")});\n`);

reporter("ct_millis", "THỜI GIAN CHẠY (%1)",
  [{ type: "field_dropdown", name: "UNIT", options: [["giây", "S"], ["mili-giây", "MS"]] }],
  "Number", COLOUR.time, "Thời gian đã trôi qua kể từ lúc mạch khởi động.",
  b => (b.getFieldValue("UNIT") === "MS" ? "((float)millis())" : "(millis() / 1000.0)"));

/* =====================================================
   TOÁN (thêm)
===================================================== */

reporter("ct_mod", "%1 CHIA LẤY DƯ %2", [num("A", 10), num("B", 3)], "Number", COLOUR.math,
  "Phần dư của phép chia (chia cho 0 cho kết quả 0).", b => `ct_mod(${code(b, "A")}, ${code(b, "B", "1")})`);

reporter("ct_pow", "%1 LŨY THỪA %2", [num("A", 2), num("B", 3)], "Number", COLOUR.math,
  "Số thứ nhất lũy thừa số thứ hai.", b => `ct_pow(${code(b, "A")}, ${code(b, "B", "1")})`);

const MATH_FUNCS = {
  SQRT: ["căn bậc hai", "ct_sqrt"], ABS: ["trị tuyệt đối", "ct_abs"], ROUND: ["làm tròn", "ct_round"],
  FLOOR: ["làm tròn xuống", "ct_floor"], CEIL: ["làm tròn lên", "ct_ceil"],
  SIN: ["sin (độ)", "ct_sin"], COS: ["cos (độ)", "ct_cos"], TAN: ["tan (độ)", "ct_tan"],
  ASIN: ["asin (ra độ)", "ct_asin"], ACOS: ["acos (ra độ)", "ct_acos"], ATAN: ["atan (ra độ)", "ct_atan"],
  LN: ["ln", "ct_ln"], LOG10: ["log", "ct_log10"], EXP: ["e ^", "ct_exp"], EXP10: ["10 ^", "ct_exp10"],
};
export const MATH_FUNC_NAMES = Object.fromEntries(Object.entries(MATH_FUNCS).map(([k, v]) => [k, v[1]]));

reporter("ct_math_func", "%1 của %2",
  [{ type: "field_dropdown", name: "FUNC", options: Object.entries(MATH_FUNCS).map(([k, v]) => [v[0], k]) }, num("X", 0)],
  "Number", COLOUR.math, "Các hàm toán: căn bậc hai, làm tròn, sin, cos, ln, log...",
  b => `${MATH_FUNCS[b.getFieldValue("FUNC")]?.[1] || "ct_abs"}(${code(b, "X")})`);

reporter("ct_minmax", "%1 của %2 và %3",
  [{ type: "field_dropdown", name: "OP", options: [["nhỏ nhất", "MIN"], ["lớn nhất", "MAX"]] }, num("A", 0), num("B", 0)],
  "Number", COLOUR.math, "Số nhỏ nhất hoặc lớn nhất trong hai số.",
  b => `${b.getFieldValue("OP") === "MAX" ? "ct_max" : "ct_min"}(${code(b, "A")}, ${code(b, "B")})`);

reporter("ct_constrain", "GIỚI HẠN %1 TỪ %2 ĐẾN %3", [num("X", 0), num("LO", 0), num("HI", 100)],
  "Number", COLOUR.math, "Giữ giá trị trong khoảng cho trước.",
  b => `ct_constrain(${code(b, "X")}, ${code(b, "LO")}, ${code(b, "HI", "100")})`);

reporter("ct_random", "SỐ NGẪU NHIÊN TỪ %1 ĐẾN %2", [num("A", 1), num("B", 10)],
  "Number", COLOUR.math, "Số nguyên ngẫu nhiên, gồm cả hai đầu.",
  b => `ct_random(${code(b, "A", "1")}, ${code(b, "B", "10")})`);

reporter("ct_round_places", "LÀM TRÒN %1 ĐẾN %2 SỐ LẺ", [num("X", 3.14159), num("N", 2)],
  "Number", COLOUR.math, "Làm tròn số thập phân đến số chữ số sau dấu phẩy.",
  b => `ct_round_places(${code(b, "X")}, ${code(b, "N", "0")})`);

const CONSTANTS = { PI: ["π", "3.14159265"], E: ["e", "2.71828183"], GOLDEN: ["φ (tỉ lệ vàng)", "1.61803399"] };
reporter("ct_math_constant", "HẰNG SỐ %1",
  [{ type: "field_dropdown", name: "NAME", options: Object.entries(CONSTANTS).map(([k, v]) => [v[0], k]) }],
  "Number", COLOUR.math, "Các hằng số toán học thường dùng.", b => CONSTANTS[b.getFieldValue("NAME")]?.[1] || "0");

/* =====================================================
   CHỮ
===================================================== */

Blockly.Blocks["ct_text"] = {
  init() {
    this.jsonInit({
      message0: "\u201C %1 \u201D",
      args0: [{ type: "field_input", name: "TEXT", text: "xin chào" }],
      output: "String", colour: COLOUR.text, tooltip: "Một đoạn chữ.",
    });
  },
};
javascriptGenerator.forBlock["ct_text"] = block => [`String(${JSON.stringify(block.getFieldValue("TEXT") ?? "")})`, javascriptGenerator.ORDER_ATOMIC];

reporter("ct_join", "NỐI %1 VỚI %2", [txt("A", "xin"), txt("B", "chào")], "String", COLOUR.text,
  "Nối hai giá trị thành một đoạn chữ (số được đổi thành chữ).", b => `(${textCode(b, "A")} + ${textCode(b, "B")})`);

reporter("ct_text_length", "ĐỘ DÀI CỦA %1", [txt("TEXT", "xin chào")], "Number", COLOUR.text,
  "Số ký tự của đoạn chữ.", b => `ct_len(${textCode(b, "TEXT")})`);

reporter("ct_text_char_at", "KÝ TỰ THỨ %1 CỦA %2", [num("N", 1), txt("TEXT", "xin chào")], "String", COLOUR.text,
  "Lấy một ký tự (đếm từ 1).", b => `ct_char_at(${textCode(b, "TEXT")}, ${code(b, "N", "1")})`);

reporter("ct_text_contains", "%1 CÓ CHỨA %2", [txt("A", "xin chào"), txt("B", "xin")], "Boolean", COLOUR.text,
  "Đúng khi đoạn chữ đầu có chứa đoạn chữ sau.", b => `ct_contains(${textCode(b, "A")}, ${textCode(b, "B")})`);

reporter("ct_text_case", "CHUYỂN %1 THÀNH %2",
  [txt("TEXT", "xin chào"), { type: "field_dropdown", name: "CASE", options: [["CHỮ HOA", "UPPER"], ["chữ thường", "LOWER"]] }],
  "String", COLOUR.text, "Đổi chữ hoa/chữ thường (chỉ chính xác với chữ không dấu).",
  b => `${b.getFieldValue("CASE") === "LOWER" ? "ct_lower" : "ct_upper"}(${textCode(b, "TEXT")})`);

reporter("ct_text_to_number", "CHUYỂN %1 THÀNH SỐ", [txt("TEXT", "123")], "Number", COLOUR.text,
  "Đổi đoạn chữ thành số (không đọc được thì cho 0).", b => `ct_to_num(${textCode(b, "TEXT")})`);

statement("ct_serial_print", "IN RA SERIAL %1", [txt("TEXT", "xin chào")], COLOUR.text,
  "Gửi giá trị ra cổng Serial (xem trong Serial Monitor).", b => `Serial.println(${textCode(b, "TEXT")});\n`);

/* =====================================================
   BIẾN (khối chuẩn của Blockly, Việt hóa + sinh mã C++)
===================================================== */

function tweak(type, fn) {
  const def = Blockly.Blocks[type];
  if (!def?.init) return;
  const base = def.init;
  def.init = function () {
    base.call(this);
    fn.call(this);
  };
}
const shadowNumber = (block, input, value) =>
  block.getInput(input)?.connection?.setShadowDom(Blockly.utils.xml.textToDom(numberShadowXml(value)));

tweak("variables_get", function () { this.setColour(COLOUR.variable); });
tweak("variables_set", function () {
  this.setColour(COLOUR.variable);
  this.getInput("VALUE")?.setCheck(null);
  shadowNumber(this, "VALUE", 0);
  this.setInputsInline(true);
});
tweak("math_change", function () {
  this.setColour(COLOUR.variable);
  this.getInput("DELTA")?.setCheck(ANY_VALUE);
  shadowNumber(this, "DELTA", 1);
  this.setInputsInline(true);
});

/** Tên biến thân thiện -> định danh C++ (bỏ dấu tiếng Việt), không trùng nhau trong cùng chương trình. */
function ascii(name) {
  return String(name).normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/đ/g, "d").replace(/Đ/g, "D")
    .replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "").toLowerCase();
}

export function varName(workspace, id) {
  const model = workspace.getVariableById(id);
  if (!model) return "v_bien";
  const isList = model.type === LIST_TYPE;
  const base = (isList ? "ds_" : "v_") + (ascii(model.name) || "x");
  const same = workspace.getAllVariables().filter(
    other => (other.type === LIST_TYPE) === isList && (isList ? "ds_" : "v_") + (ascii(other.name) || "x") === base
  );
  const index = same.findIndex(other => other.getId() === model.getId());
  return index <= 0 ? base : `${base}_${index + 1}`;
}

javascriptGenerator.forBlock["variables_get"] = block =>
  [varName(block.workspace, block.getFieldValue("VAR")), javascriptGenerator.ORDER_ATOMIC];

/*
 * Khối lấy tham số của thủ tục. Khác với variables_get, khối này được tạo trực tiếp
 * từ danh sách tham số trên chữ ký "TẠO KHỐI ... với X" và lưu đúng ID tham số,
 * nhờ vậy không nhầm tham số X với một biến toàn cục cũng tên X.
 */
Blockly.Blocks["ct_procedure_parameter"] = {
  init() {
    this.appendDummyInput().appendField(new Blockly.FieldLabel("X"), "LABEL");
    this.setOutput(true, null);
    this.setColour("#8b5cf6");
    this.setTooltip("Tham số của khối tự tạo. Kéo trực tiếp vào bên trong đúng khối TẠO KHỐI.");
    this.parameterIndex_ = 0;
    this.parameterName_ = "X";
    this.procedureName_ = "";
    this.procedureId_ = "";
  },
  mutationToDom() {
    const mutation = Blockly.utils.xml.createElement("mutation");
    if (this.parameterIndex_ >= 0) mutation.setAttribute("index", String(this.parameterIndex_));
    mutation.setAttribute("name", this.parameterName_ || "X");
    mutation.setAttribute("procedure", this.procedureName_ || "");
    mutation.setAttribute("procedureId", this.procedureId_ || "");
    return mutation;
  },
  domToMutation(mutation) {
    this.parameterIndex_ = mutation.hasAttribute("index") ? Math.max(0, Number(mutation.getAttribute("index")) || 0) : -1;
    this.parameterName_ = mutation.getAttribute("name") || "X";
    this.procedureName_ = mutation.getAttribute("procedure") || "";
    this.procedureId_ = mutation.getAttribute("procedureId") || "";
    this.getField("LABEL")?.setValue(this.parameterName_);
    this.setTooltip(`Tham số \"${this.parameterName_}\" của khối \"${this.procedureName_ || "tự tạo"}\". Kéo vào phần định nghĩa khối tương ứng.`);
  },
  saveExtraState() {
    return { index: this.parameterIndex_, name: this.parameterName_, procedure: this.procedureName_, procedureId: this.procedureId_ };
  },
  loadExtraState(state) {
    this.parameterIndex_ = Number.isInteger(state?.index) ? state.index : -1;
    this.parameterName_ = state?.name || "X";
    this.procedureName_ = state?.procedure || "";
    this.procedureId_ = state?.procedureId || "";
    this.getField("LABEL")?.setValue(this.parameterName_);
    this.setTooltip(`Tham số \"${this.parameterName_}\" của khối \"${this.procedureName_ || "tự tạo"}\". Kéo vào phần định nghĩa khối tương ứng.`);
  },
};

// Tên tham số được tạo theo vị trí trong từng hàm (arg0, arg1...), không dùng tên
// biến Blockly nên biến toàn cục X và tham số X luôn độc lập.
export function procedureArgumentCodeName(index) {
  // Prefix riêng pN; biến toàn cục của CT Robot EDU luôn được sinh thành v_*.
  return `p${Math.max(0, Number(index) || 0)}`;
}

javascriptGenerator.forBlock["ct_procedure_parameter"] = block => {
  let parent = block.getParent?.();
  while (parent && parent.type !== "procedures_defnoreturn") parent = parent.getParent?.();
  if (!parent) {
    block.setWarningText?.("Khối tham số chỉ sử dụng bên trong phần định nghĩa TẠO KHỐI.");
    return ["0", javascriptGenerator.ORDER_ATOMIC];
  }
  if ((block.procedureId_ && block.procedureId_ !== parent.id) ||
      (!block.procedureId_ && block.procedureName_ && block.procedureName_ !== parent.getFieldValue("NAME"))) {
    block.setWarningText?.("Tham số này thuộc một khối định nghĩa khác. Hãy kéo tham số từ tiêu đề của hàm hiện tại.");
    return ["0", javascriptGenerator.ORDER_ATOMIC];
  }
  const names = parent.arguments_ || (parent.getVarModels?.() || []).map(model => model.name);
  const index = block.parameterIndex_ >= 0 ? block.parameterIndex_ : names.indexOf(block.parameterName_);
  if (index < 0 || index >= names.length) {
    block.setWarningText?.("Không tìm thấy tham số này trong khối định nghĩa. Hãy kéo lại đúng khối tham số.");
    return ["0", javascriptGenerator.ORDER_ATOMIC];
  }
  block.setWarningText?.(null);
  return [procedureArgumentCodeName(index), javascriptGenerator.ORDER_ATOMIC];
};

javascriptGenerator.forBlock["variables_set"] = block => {
  const id = block.getFieldValue("VAR");
  const type = programVariableTypes(block.workspace).get(id) || "Number";
  return `${varName(block.workspace, id)} = ${code(block, "VALUE", type === "String" ? 'String("")' : "0")};\n`;
};

javascriptGenerator.forBlock["math_change"] = block =>
  `${varName(block.workspace, block.getFieldValue("VAR"))} += ${code(block, "DELTA", "1")};\n`;

// Bộ sinh mã JavaScript của Blockly tự chèn dòng `var a, b;` vào đầu chương trình; ta khai báo biến
// bằng C++ riêng (buildProgramDeclarations) nên bỏ dòng đó.
{
  const baseInit = javascriptGenerator.init.bind(javascriptGenerator);
  javascriptGenerator.init = function (workspace) {
    baseInit(workspace);
    delete this.definitions_?.variables;
  };
}

/* ---------- Suy ra kiểu biến (C++ cần khai báo kiểu) ---------- */

const STRING_BLOCKS = new Set(["ct_text", "ct_join", "ct_text_char_at", "ct_text_case"]);
const BOOLEAN_BLOCKS = new Set(["ct_compare", "ct_boolean", "ct_logic", "ct_not", "ct_between", "ct_text_contains", "ct_list_contains"]);

function inferType(block, known) {
  if (!block) return "Number";
  if (STRING_BLOCKS.has(block.type)) return "String";
  if (BOOLEAN_BLOCKS.has(block.type)) return "Boolean";
  if (block.type === "variables_get") return known.get(block.getFieldValue("VAR")) || null;
  if (block.type === "ct_ternary") return inferType(block.getInputTargetBlock("A"), known);
  return "Number";
}

/** Map id biến -> "Number" | "String" | "Boolean" | "List" theo giá trị được gán trong chương trình. */
export function programVariableTypes(workspace) {
  const types = new Map();
  for (const model of workspace.getAllVariables()) if (model.type === LIST_TYPE) types.set(model.getId(), LIST_TYPE);
  const sets = workspace.getAllBlocks(false).filter(b => b.type === "variables_set");
  for (let pass = 0; pass < 3; pass++) {
    for (const block of sets) {
      const id = block.getFieldValue("VAR");
      if (types.has(id)) continue;
      const found = inferType(block.getInputTargetBlock("VALUE"), types);
      if (found) types.set(id, found);
    }
  }
  return types;
}

/** Khai báo biến/danh sách ở mức toàn cục (C++ và Python dùng chung một đoạn mã). */
export function buildProgramDeclarations(workspace) {
  const used = new Set();
  for (const block of workspace.getAllBlocks(false)) {
    for (const field of ["VAR", "LIST"]) {
      if (!block.getField?.(field)) continue;
      // Tham số thủ tục dùng khối ct_procedure_parameter riêng (arg0, arg1...),
      // vì vậy các trường VAR/LIST ở đây luôn là biến/danh sách thực sự của chương trình.
      const id = block.getFieldValue(field);
      if (id) used.add(id);
    }
  }
  if (!used.size) return "";
  const types = programVariableTypes(workspace);
  const lines = [];
  for (const model of workspace.getAllVariables()) {
    if (!used.has(model.getId())) continue;
    const name = varName(workspace, model.getId());
    const type = types.get(model.getId()) || "Number";
    if (type === LIST_TYPE) lines.push(`CTList ${name};`);
    else if (type === "String") lines.push(`String ${name} = String("");`);
    else if (type === "Boolean") lines.push(`bool ${name} = false;`);
    else lines.push(`float ${name} = 0;`);
  }
  return lines.length ? `// ===== Biến và danh sách =====\n${lines.join("\n")}\n` : "";
}

/* =====================================================
   DANH SÁCH (số thực, tối đa CT_LIST_MAX phần tử)
===================================================== */

const listField = { type: "field_variable", name: "LIST", variable: "danh sách", variableTypes: [LIST_TYPE], defaultType: LIST_TYPE };
const list = b => varName(b.workspace, b.getFieldValue("LIST"));

statement("ct_list_add", "THÊM %1 VÀO %2", [num("ITEM", 1), listField], COLOUR.list,
  "Thêm một giá trị vào cuối danh sách.", b => `ct_list_add(${list(b)}, ${code(b, "ITEM", "1")});\n`);
statement("ct_list_insert", "CHÈN %1 VÀO VỊ TRÍ %2 CỦA %3", [num("ITEM", 1), num("INDEX", 1), listField], COLOUR.list,
  "Chèn giá trị vào vị trí cho trước (đếm từ 1).", b => `ct_list_insert(${list(b)}, ${code(b, "INDEX", "1")}, ${code(b, "ITEM", "1")});\n`);
statement("ct_list_remove", "XÓA MỤC THỨ %1 CỦA %2", [num("INDEX", 1), listField], COLOUR.list,
  "Xóa một mục khỏi danh sách.", b => `ct_list_remove(${list(b)}, ${code(b, "INDEX", "1")});\n`);
statement("ct_list_set", "ĐẶT MỤC THỨ %1 CỦA %2 = %3", [num("INDEX", 1), listField, num("ITEM", 0)], COLOUR.list,
  "Thay giá trị của một mục.", b => `ct_list_set(${list(b)}, ${code(b, "INDEX", "1")}, ${code(b, "ITEM", "0")});\n`);
statement("ct_list_clear", "XÓA HẾT MỤC CỦA %1", [listField], COLOUR.list,
  "Làm trống danh sách.", b => `ct_list_clear(${list(b)});\n`);

reporter("ct_list_get", "MỤC THỨ %1 CỦA %2", [num("INDEX", 1), listField], "Number", COLOUR.list,
  "Giá trị của một mục (đếm từ 1; ngoài phạm vi cho 0).", b => `ct_list_get(${list(b)}, ${code(b, "INDEX", "1")})`);
reporter("ct_list_length", "ĐỘ DÀI DANH SÁCH %1", [listField], "Number", COLOUR.list,
  "Số mục đang có trong danh sách.", b => `ct_list_len(${list(b)})`);
reporter("ct_list_index", "VỊ TRÍ CỦA %1 TRONG %2", [num("ITEM", 1), listField], "Number", COLOUR.list,
  "Vị trí đầu tiên của giá trị (0 nếu không có).", b => `ct_list_index(${list(b)}, ${code(b, "ITEM", "1")})`);
reporter("ct_list_contains", "%1 CÓ CHỨA %2", [listField, num("ITEM", 1)], "Boolean", COLOUR.list,
  "Đúng khi danh sách có giá trị này.", b => `ct_list_contains(${list(b)}, ${code(b, "ITEM", "1")})`);

/* ---------- Thanh công cụ động: nút "Tạo danh sách" + các khối ---------- */

const LIST_FLYOUT_BLOCKS = [
  ["ct_list_add", { ITEM: 1 }], ["ct_list_insert", { ITEM: 1, INDEX: 1 }], ["ct_list_remove", { INDEX: 1 }],
  ["ct_list_set", { INDEX: 1, ITEM: 0 }], ["ct_list_clear", {}],
  ["ct_list_get", { INDEX: 1 }], ["ct_list_length", {}], ["ct_list_index", { ITEM: 1 }], ["ct_list_contains", { ITEM: 1 }],
];

export function listFlyoutItems(workspace) {
  const xml = Blockly.utils.xml;
  const items = [xml.textToDom('<button text="Tạo danh sách..." callbackKey="CT_CREATE_LIST"></button>')];
  const lists = workspace.getVariablesOfType(LIST_TYPE);
  if (!lists.length) return items;
  const model = lists[lists.length - 1];
  const esc = s => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  for (const [type, inputs] of LIST_FLYOUT_BLOCKS) {
    const values = Object.entries(inputs).map(([name, v]) => `<value name="${name}">${numberShadowXml(v)}</value>`).join("");
    items.push(xml.textToDom(
      `<block type="${type}"><field name="LIST" id="${esc(model.getId())}" variabletype="${LIST_TYPE}">${esc(model.name)}</field>${values}</block>`
    ));
  }
  return items;
}

/** Hỏi tên rồi tạo danh sách mới (không dùng hộp thoại "Tạo biến" vì nó ghi "Tên biến mới"). */
export function createListWithPrompt(workspace) {
  Blockly.dialog.prompt("Tên danh sách mới:", "", name => {
    const clean = String(name ?? "").trim();
    if (!clean) return;
    const existing = workspace.getAllVariables().find(v => v.name.toLowerCase() === clean.toLowerCase());
    if (existing && existing.type !== LIST_TYPE) {
      Blockly.dialog.alert(`Tên "${clean}" đã được dùng cho một biến. Hãy chọn tên khác.`);
      return;
    }
    if (!existing) workspace.createVariable(clean, LIST_TYPE);
    workspace.refreshToolboxSelection?.();
  });
}

/** Danh mục "Khối của tôi": nút tạo khối + các khối gọi thủ tục đã định nghĩa.
 * Khối tham số không đặt ở flyout nữa: chúng xuất hiện dưới dạng block thường
 * ngay trên chữ ký TẠO KHỐI để người dùng kéo trực tiếp vào phần thân hàm.
 */
export function myBlocksFlyoutItems(workspace) {
  const xml = Blockly.utils.xml;
  const items = [xml.textToDom('<button text="Tạo khối..." callbackKey="CT_CREATE_PROCEDURE"></button>')];

  const generated = Blockly.Procedures.flyoutCategory(workspace);
  for (const node of generated) {
    if (node.tagName?.toLowerCase() !== "block") continue;
    if (node.getAttribute("type") === "procedures_callnoreturn") items.push(node);
  }
  return items;
}

/** Hỏi tên trước khi tạo; từ chối tên đã tồn tại hoặc trùng sau chuẩn hóa sang mã nguồn. */
export function createProcedureBlock(workspace) {
  if (!workspace) return;
  Blockly.dialog.prompt("Tên khối mới:", "khoi_moi", name => {
    const clean = String(name ?? "").trim();
    if (!clean) return;
    const duplicate = findDuplicateProcedure(workspace, clean);
    if (duplicate) {
      Blockly.dialog.alert(`Không thể tạo khối “${clean}” vì tên hàm đã được sử dụng. Vui lòng chọn tên khác.`);
      return;
    }
    const block = workspace.newBlock("procedures_defnoreturn");
    block.setFieldValue(clean, "NAME");
    block.initSvg();
    block.render();
    const metrics = workspace.getMetrics?.();
    const x = (metrics?.viewLeft ?? 0) + 48;
    const topBlocks = workspace.getTopBlocks?.(false) || [];
    const bottomOfWorkspace = topBlocks.reduce((bottom, topBlock) => {
      if (topBlock === block) return bottom;
      const position = topBlock.getRelativeToSurfaceXY?.();
      const height = topBlock.getHeightWidth?.().height || topBlock.getHeight?.() || 64;
      return position ? Math.max(bottom, position.y + height + 40) : bottom;
    }, (metrics?.viewTop ?? 0) + 48);
    block.moveBy(x, bottomOfWorkspace);
    block.select?.();
    workspace.refreshToolboxSelection?.();
  });
}

export function registerProgramToolbox(workspace) {
  workspace.registerButtonCallback("CT_CREATE_LIST", button => createListWithPrompt(button.getTargetWorkspace()));
  workspace.registerToolboxCategoryCallback("CT_LISTS", listFlyoutItems);
  workspace.registerButtonCallback("CT_CREATE_PROCEDURE", button => createProcedureBlock(button.getTargetWorkspace()));
  workspace.registerToolboxCategoryCallback("CT_MY_BLOCKS", myBlocksFlyoutItems);
}
