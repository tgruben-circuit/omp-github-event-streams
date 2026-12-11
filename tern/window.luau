local home = tern.getenv("HOME")
if not home or home == "" then return end

local inbox = home .. "/.omp/pr-watch-tern"
local seen = {}
local ttl = 30
local dismiss

local function cssText(text)
	return text:gsub("%c", " "):gsub("\\", "\\\\"):gsub('"', '\\"')
end

-- A separate window banner, styled like Tern's completion card without
-- restyling built-in notifications or simulating process completion.
local function showBanner(text)
	local pr, summary = text:match("^(PR #%d+) · (.+)$")
	local title = pr and ("GitHub · " .. pr) or "GitHub PR Watch"
	summary = (summary or text):gsub("^Review Feedback: (@[%w%-]+)$", "Review feedback from %1")
	tern.css("pr-watch-banner", [[
		body::before, body::after {
			position: fixed;
			right: 20px;
			width: min(344px, calc(100vw - 40px));
			box-sizing: border-box;
			pointer-events: none;
			white-space: nowrap;
			overflow: hidden;
			text-overflow: ellipsis;
			font-size: 13px;
			line-height: 16px;
		}
		body::before {
			content: "]] .. cssText(title) .. [[";
			top: 48px;
			z-index: 5000;
			height: 60px;
			padding: 12px 16px 0 58px;
			border-radius: 20px;
			background-color: #292b30;
			background-image: url("data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20viewBox='0%200%2032%2032'%3E%3Crect%20width='32'%20height='32'%20rx='8'%20fill='%2317191d'/%3E%3Cpath%20d='M12%2010v12m0-5h4a5%205%200%200%200%205-5'%20fill='none'%20stroke='%23e6e9ef'%20stroke-width='1.5'/%3E%3Ccircle%20cx='12'%20cy='10'%20r='2.5'%20fill='%23e6e9ef'/%3E%3Ccircle%20cx='12'%20cy='22'%20r='2.5'%20fill='%23e6e9ef'/%3E%3Ccircle%20cx='21'%20cy='10'%20r='2.5'%20fill='%23e6e9ef'/%3E%3C/svg%3E");
			background-repeat: no-repeat;
			background-size: 32px 32px;
			background-position: 15px center;
			color: #f3f4f7;
			border: 1px solid #3b3d42;
			box-shadow: 0 8px 24px rgba(0, 0, 0, .24);
			font-weight: 650;
		}
		body::after {
			content: "]] .. cssText(summary) .. [[";
			top: 78px;
			z-index: 5001;
			padding: 0 16px 0 59px;
			color: #e1e4eb;
			font-weight: 400;
		}
	]])
	if dismiss then dismiss:cancel() end
	dismiss = tern.timer(5500, function()
		tern.css("pr-watch-banner", "")
		dismiss = nil
	end)
end

-- Route alerts to the window containing the watch, regardless of pane focus.
local function poll(cx)
	if not cx or not tern.fs.exists(inbox) then return end
	local now = os.time()
	for name, at in pairs(seen) do
		if now - at > ttl then seen[name] = nil end
	end
	local panes = {}
	for _, info in ipairs(cx.session:panes()) do
		panes[info.pane] = true
	end
	local listed, names = pcall(tern.fs.list, inbox)
	if not listed then return end
	for _, name in ipairs(names) do
		local stamp, paneId = string.match(name, "^(%d+)%-(%d+)%-[%x%-]+%.txt$")
		local at, pane = tonumber(stamp), tonumber(paneId)
		if at and pane and at <= now + 1 and now - at <= ttl and panes[pane] and not seen[name] then
			seen[name] = at
			local ok, text = pcall(tern.fs.read, inbox .. "/" .. name, 2048)
			if ok and #text > 0 and #text <= 2048 then
				showBanner(text)
			end
		end
	end
end

local function tick(cx)
	tern.timer(1000, tick)
	poll(cx)
end

-- Start on load, not window_start: this must also run after a plugin reload.
tern.timer(1000, tick)
