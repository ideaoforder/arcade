# frozen_string_literal: true

# Host-side helpers for bin/invite, bin/revoke and bin/access: they edit
# data/gate/invites.yml, which the gatekeeper container re-reads on change.

require "yaml"
require "securerandom"
require "date"
require "fileutils"
require "socket"

module InvitesFile
  ROOT = File.expand_path("..", __dir__)
  DIR  = File.join(ROOT, "data", "gate")
  PATH = File.join(DIR, "invites.yml")
  LOG  = File.join(DIR, "access.log")

  module_function

  def load
    File.exist?(PATH) ? (YAML.safe_load_file(PATH, permitted_classes: [Date]) || {}) : {}
  end

  # Yields the invites hash; writes it back atomically. Returns the block's value.
  def update
    FileUtils.mkdir_p(DIR)
    invites = load
    result = yield invites
    tmp = "#{PATH}.tmp"
    File.write(tmp, "# Managed by bin/invite and bin/revoke. Tokens are secrets.\n" + YAML.dump(invites.sort.to_h))
    File.chmod(0o600, tmp)
    File.rename(tmp, PATH)
    result
  end

  def normalize(name)
    n = name.to_s.strip.downcase
    abort "Names are letters, digits, - and _ (got #{name.inspect})" unless n.match?(/\A[a-z0-9][a-z0-9_-]{0,31}\z/)
    n
  end

  def new_token = SecureRandom.urlsafe_base64(18)

  def env
    @env ||= begin
      file = File.join(ROOT, ".env")
      pairs = File.exist?(file) ? File.readlines(file).filter_map { |l| l.strip.match(/\A([A-Z_]+)=(.*)\z/)&.captures } : []
      pairs.to_h.merge(ENV.to_h.slice("ARCADE_URL", "SITE_ADDRESS", "HTTP_PORT"))
    end
  end

  def base_url
    return env["ARCADE_URL"].chomp("/") unless env["ARCADE_URL"].to_s.empty?

    site = env["SITE_ADDRESS"].to_s
    return "https://#{site}" unless site.empty? || site.start_with?(":")

    "http://#{lan_ip}:#{env.fetch('HTTP_PORT', '8080')}"
  end

  def lan_ip
    Socket.ip_address_list.find { |a| a.ipv4_private? }&.ip_address || "localhost"
  end
end
