output "instance_id" {
  value = aws_instance.production.id
}

output "public_ip" {
  value = aws_eip.production.public_ip
}

output "public_dns" {
  value = aws_instance.production.public_dns
}

output "ssh_command" {
  value = "ssh -i production.pem ubuntu@${aws_eip.production.public_ip}"
}

output "github_actions_role_arn" {
  description = "Pass this value to 'role-to-assume' in your GitHub Actions workflow step."
  value       = aws_iam_role.github_deploy_role.arn
}