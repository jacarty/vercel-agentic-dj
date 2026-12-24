# Reads .github/maintenance/policy.yml for the workflows, so each setting is
# read and checked in one place.
#
#   ruby .github/scripts/policy.rb <setting> [arguments]
#
# It prints the setting, one value per line, or fails and says why. What a
# workflow does when this fails is the workflow's own decision: each call
# says what it falls back to.
require "yaml"
require "json"

policy = YAML.safe_load(File.read(File.join(__dir__, "..", "maintenance", "policy.yml")))
review = policy["review"]
repair = policy["repair"] || {}

# Whether a reviewed major or new 0.x version may release: only the word true.
release = review.is_a?(Hash) && review["release"] == true

# Where and how the update's packages are installed for Claude to read: the
# folder, then the command.
install = lambda do
  settings = review.is_a?(Hash) && review["install"].is_a?(Hash) ? review["install"] : {}
  folder = settings.fetch("in", ".").to_s
  command = settings["run"].to_s
  raise "review.install must be a mapping with in and run" unless review.nil? || !review.is_a?(Hash) || review["install"].nil? || review["install"].is_a?(Hash)
  raise "review.install.run must be one line of text" unless settings["run"].nil? || (settings["run"].is_a?(String) && !command.match?(/[\r\n]/))
  raise "review.install.in is not a folder in this repository" unless folder == "." || folder.match?(%r{\A[A-Za-z0-9_][A-Za-z0-9._-]*(/[A-Za-z0-9_][A-Za-z0-9._-]*)*\z})
  [folder, command]
end

# Whether the repository has CI of its own. It has none only where the policy
# says so outright: a website, and ci_checks written as an empty list.
# Anything else, a missing or mistyped setting included, counts as having CI.
own_ci = !(policy.key?("host") && policy["ci_checks"].is_a?(Array) && policy["ci_checks"].empty?)

# The sites, as the JSON the smoke tests and the site lookup read.
write_sites = lambda do
  sites = policy.fetch("sites")
  File.write(".github/sites.json", JSON.pretty_generate("sites" => sites))
  sites
end

case ARGV[0]
when "host"
  # Whether there is a website, and so a preview to test.
  puts policy.key?("host")
when "release"
  puts release
when "required-check"
  puts policy.fetch("required_check")
when "checks"
  # Every check the branch must require: the gate's, then the repository's
  # own. With no website those are the only test, so there must be some.
  own = Array(policy["ci_checks"]).map(&:to_s)
  abort "no ci_checks" if !policy.key?("host") && own.empty?
  puts policy.fetch("required_check"), own
when "node"
  puts "node=#{policy.fetch("node")}"
when "manifests"
  # The files an update may change, and the paths a fix may: one per line,
  # each written to the file named.
  File.write(ARGV[1], policy.fetch("manifests").join("\n") + "\n")
  File.write(ARGV[2], Array(repair["paths"]).map { |path| "#{path}\n" }.join)
when "fix-limit"
  # How many fixes an update may carry: none while the fix loop is off.
  limit = Array(repair["paths"]).empty? ? 0 : Integer(repair.fetch("max_attempts", 3))
  raise "repair.max_attempts must be between 1 and 3" unless limit == 0 || (1..3).cover?(limit)
  puts limit
when "preview"
  # For the gate's preview tests: the sites file, and step outputs.
  write_sites.call
  minutes = Integer(policy.fetch("host").fetch("wait_minutes"))
  raise "host.wait_minutes must be between 1 and 20" unless (1..20).cover?(minutes)
  puts "wait_minutes=#{minutes}", "node=#{policy.fetch("node")}"
when "production"
  # For the live site's tests: the sites file, and step outputs. A run that
  # no deployment started tests every site, and can read one test user.
  sites = write_sites.call
  puts "node=#{policy.fetch("node")}"
  if ARGV[1] != "deployment_status"
    pairs = sites.map { |site| site["signIn"] }.compact.map { |sign_in| [sign_in.fetch("emailSecret"), sign_in.fetch("passwordSecret")] }.uniq
    raise "the sites that sign in name different test-user secrets, and the daily run can read only one pair" if pairs.length > 1
    puts "email_secret=#{pairs[0][0]}", "password_secret=#{pairs[0][1]}" unless pairs.empty?
  end
when "review"
  # For the assessment: whether it is on, whether it releases, the install
  # folder and command, and whether the repository has CI of its own.
  puts !review.nil?, release, *install.call, own_ci
when "repair"
  # For the fix loop: how many attempts, the edits Claude is allowed, whether
  # there is a website, the install folder and command, and whether the
  # repository has CI of its own.
  paths = Array(repair["paths"])
  ok = paths.all? { |p| p.is_a?(String) && p.match?(%r{\A[A-Za-z0-9_-][A-Za-z0-9._-]*/[A-Za-z0-9._/*-]*\z}) && !p.include?("..") }
  raise "repair.paths has a pattern that cannot be used" unless ok
  limit = Integer(repair.fetch("max_attempts", 3))
  raise "repair.max_attempts must be between 1 and 3" unless (1..3).cover?(limit)
  puts limit, paths.map { |p| "Edit(#{p})" }.join(","), policy.key?("host"), *install.call, own_ci
else
  abort "policy.rb: unknown setting #{ARGV[0].inspect}"
end
